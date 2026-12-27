'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Security check, stage 3: the behaviour of the host (lib/security.js reads the findings). Linux only, read from
 * /proc without running any command:
 *
 * - Listening ports (TCP and UDP) with the process that holds them: a port that was not open before.
 * - Outgoing connections of the processes of the ioBroker user to public addresses: a network (IPv4 /24, IPv6 /48)
 *   a process never talked to before, and connections to ports typical of mining pools.
 * - CPU: a process of the ioBroker user that runs at a high load for a long time (what a miner looks like), and
 *   processes of the ioBroker user that were not there before.
 *
 * Without /proc (Windows, macOS) only the CPU load of the instances is watched, from the states
 * system.adapter.<instance>.cpu that js-controller writes on every system (sampleInstances).
 *
 * pi-agent samples every few minutes; short connections between two samples are not seen. At first it learns what is
 * usual (a day for ports and processes, a week for addresses) and reports nothing new in that time.
 */

const STATE_FILE = 'security-behaviour.json';
const STATE_VERSION = 1;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Learning time before something counts as new. */
const LEARN_PORTS_MS = DAY_MS;
const LEARN_PROCESSES_MS = DAY_MS;
const LEARN_REMOTES_MS = 7 * DAY_MS;
/** Something first seen this long ago is usual again and no longer reported. */
const REPORT_MS = 7 * DAY_MS;
/** A process at this load (percent of one core) for this long is reported. */
const HIGH_CPU = 80;
const HIGH_CPU_MS = HOUR_MS;
/** At most this many networks are kept per process. */
const MAX_REMOTES = 500;
/** Ports of mining pools (stratum), as miners use them. */
const MINING_PORTS = new Set([3333, 3334, 3357, 4444, 5555, 7777, 8888, 9999, 14433, 14444, 45560, 45700]);
/**
 * Known services on one of these ports, for this process and network only: the Homematic IP cloud (eQ-3) keeps the
 * websocket of the adapter hmip on port 8888, on a changing server of this network (lookup.homematic.com is there too).
 */
const KNOWN_SERVICES = [{ process: /^(?:io\.hmip\.\d+|ioBroker user)$/, network: '62.113.249.0/24', port: 8888 }];
/** TCP states in /proc/net/tcp. */
const TCP_LISTEN = '0A';
const TCP_ESTABLISHED = '01';
/** An unconnected UDP socket ("listening"). */
const UDP_UNCONNECTED = '07';
/** The ports Linux gives to sockets that ask for none, unless ip_local_port_range says otherwise. */
const EPHEMERAL_PORTS = [32768, 60999];
/** The dynamic loader of Linux: started with a program as its argument, it runs that program. */
const LOADER = /^ld-(?:linux|musl|\d)[\w.-]*\.so(?:\.\d+)*$/;
/** Options of the loader that are followed by a value. */
const LOADER_VALUE_OPTIONS = new Set([
    '--library-path',
    '--argv0',
    '--preload',
    '--audit',
    '--inhibit-rpath',
    '--glibc-hwcaps-prepend',
    '--glibc-hwcaps-mask',
]);
/** Programs that run any script: two processes of this name need not be the same thing. */
const INTERPRETER = /^(?:python|perl|ruby|php|java|lua|sh$|bash$|dash$|busybox$|nc$|ncat$|socat$|node$|nodejs$)/;
/** The owner of a socket whose process is not known. */
const UNKNOWN_OWNER = 'ioBroker user';

/**
 * Access to /proc, replaceable in tests.
 *
 * @param {string} [root] usually /proc
 * @returns {{ read: (rel: string) => string | null, pids: () => string[], sockets: (pid: string) => string[] | null }} reader (sockets: null when the system does not allow to look)
 */
function procReader(root = '/proc') {
    return {
        read: rel => {
            try {
                return fs.readFileSync(path.join(root, rel), 'utf8');
            } catch {
                return null;
            }
        },
        pids: () => {
            try {
                return fs.readdirSync(root).filter(name => /^\d+$/.test(name));
            } catch {
                return [];
            }
        },
        sockets: pid => {
            let fds;
            try {
                fds = fs.readdirSync(path.join(root, pid, 'fd'));
            } catch (e) {
                // a process that ended meanwhile has no sockets
                return e.code === 'EACCES' || e.code === 'EPERM' ? null : [];
            }
            const inodes = [];
            for (const fd of fds) {
                try {
                    const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(path.join(root, pid, 'fd', fd)));
                    if (m) {
                        inodes.push(m[1]);
                    }
                } catch {
                    // closed meanwhile
                }
            }
            return inodes;
        },
    };
}

/**
 * An address of /proc/net/tcp(6) as text: "0100007F" -> "127.0.0.1", 32 hex digits -> IPv6.
 *
 * @param {string} hex address as /proc writes it (little-endian words)
 * @returns {string} address
 */
function procAddress(hex) {
    const word = w =>
        w
            .match(/../g)
            .reverse()
            .map(b => Number.parseInt(b, 16));
    if (hex.length === 8) {
        return word(hex).join('.');
    }
    const bytes = [];
    for (let i = 0; i < 32; i += 8) {
        bytes.push(...word(hex.slice(i, i + 8)));
    }
    // an IPv4 address mapped into IPv6
    if (bytes.slice(0, 10).every(b => b === 0) && bytes[10] === 255 && bytes[11] === 255) {
        return bytes.slice(12).join('.');
    }
    const groups = [];
    for (let i = 0; i < 16; i += 2) {
        groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
    }
    return groups.join(':').replace(/(^|:)0(:0)+(:|$)/, '::');
}

/**
 * The sockets of one /proc/net file.
 *
 * @param {string | null} text content of /proc/net/tcp, tcp6, udp or udp6
 * @param {string} proto "tcp" or "udp"
 * @returns {Array<{ proto: string, local: string, localPort: number, remote: string, remotePort: number, state: string, uid: number, inode: string }>} sockets
 */
function parseSockets(text, proto) {
    const sockets = [];
    for (const line of String(text || '')
        .split('\n')
        .slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f.length < 10) {
            continue;
        }
        const [local, localPort] = f[1].split(':');
        const [remote, remotePort] = f[2].split(':');
        sockets.push({
            proto,
            local: procAddress(local),
            localPort: Number.parseInt(localPort, 16),
            remote: procAddress(remote),
            remotePort: Number.parseInt(remotePort, 16),
            state: f[3],
            uid: Number(f[7]),
            inode: f[9],
        });
    }
    return sockets;
}

/**
 * Whether an address is the host itself, the local network or not routed (no "new address" for these).
 *
 * @param {string} ip address
 * @returns {boolean} true for loopback, private, link-local, unspecified
 */
function isLocalAddress(ip) {
    if (ip.includes(':')) {
        const lower = ip.toLowerCase();
        return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
    }
    const [a, b] = ip.split('.').map(Number);
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127)
    );
}

/**
 * The network of an address as it is remembered: IPv4 /24, IPv6 /48 (services move within their networks).
 *
 * @param {string} ip address
 * @returns {string} e.g. "142.250.74.0/24"
 */
function networkOf(ip) {
    if (ip.includes(':')) {
        const groups = ip.split('::')[0].split(':');
        return `${groups.slice(0, 3).join(':')}::/48`;
    }
    return `${ip.split('.').slice(0, 3).join('.')}.0/24`;
}

/**
 * The arguments of a process without the dynamic loader: "ld-linux-x86-64.so.2 --library-path /x /x/soloist -n y" is
 * the program soloist.
 *
 * @param {string | null} cmdline content of /proc/<pid>/cmdline
 * @returns {{ args: string[], loader: string }} arguments from the program on; the name of the loader or ""
 */
function withoutLoader(cmdline) {
    const args = String(cmdline || '')
        .split('\0')
        .filter(Boolean);
    const loader = path.posix.basename(args[0] || '');
    if (!LOADER.test(loader)) {
        return { args, loader: '' };
    }
    let i = 1;
    while (args[i]?.startsWith('--')) {
        i += LOADER_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
    }
    return args[i] ? { args: args.slice(i), loader } : { args, loader: '' };
}

/**
 * The name of a process: its title for adapters ("io.telegram.0"), else the command.
 *
 * @param {string | null} cmdline content of /proc/<pid>/cmdline
 * @param {string | null} comm content of /proc/<pid>/comm
 * @returns {string} name
 */
function processName(cmdline, comm) {
    const { args } = withoutLoader(cmdline);
    const first = args[0] ? args[0].trim() : '';
    if (/^io\.|^iobroker/.test(first)) {
        return first.split(/\s/)[0];
    }
    if (first) {
        const base = path.posix.basename(first.split(/\s/)[0]);
        // node scripts: the script names the process
        if (/^node(js)?$/.test(base) && args[1]) {
            return `node ${path.posix.basename(args[1])}`;
        }
        return base;
    }
    return String(comm || '').trim() || '?';
}

/**
 * The key of a connection to a port of mining pools: process, network and port. Not the single address, because the
 * servers of a cloud change with every connection and each would be a new finding, also after an accepted one.
 *
 * @param {string} name process
 * @param {string} network network of the address (networkOf)
 * @param {number} port remote port
 * @returns {string} key, or "" for a known service
 */
function miningKey(name, network, port) {
    const known = KNOWN_SERVICES.some(s => s.port === port && s.network === network && s.process.test(name));
    return known ? '' : `${name} -> ${network} port ${port}`;
}

/**
 * The kept connections to ports of mining pools; up to 0.16.1 the key had the single address ("x -> 1.2.3.4:3333").
 *
 * @param {unknown} saved key -> first seen
 * @returns {Record<string, number>} with the keys of miningKey, the earliest time of each
 */
function readMining(saved) {
    const mining = new Map();
    for (const [old, first] of Object.entries(Object(saved))) {
        const m = /^(.*) -> ([^/]+):(\d+)$/.exec(old);
        const key = m ? miningKey(m[1], networkOf(m[2]), Number(m[3])) : old;
        if (key) {
            mining.set(key, Math.min(mining.get(key) ?? Infinity, Number(first)));
        }
    }
    return Object.fromEntries(mining);
}

/**
 * The ports for sockets that ask for none.
 *
 * @param {string | null} text content of /proc/sys/net/ipv4/ip_local_port_range
 * @returns {number[]} first and last port
 */
function ephemeralPorts(text) {
    const m = /^\s*(\d+)\s+(\d+)/.exec(String(text || ''));
    return m ? [Number(m[1]), Number(m[2])] : EPHEMERAL_PORTS;
}

/** Processes of the ioBroker user that are expected: ioBroker itself, the adapters, npm and the shells it runs. */
const USUAL_PROCESS = /^(?:io\.|iobroker|npm|node npm-cli\.js$|sh$|bash$)/;

/**
 * The behaviour watch of the host.
 *
 * @param {object} options where and how
 * @param {() => string} options.dataDir data directory of the instance
 * @param {{ debug: (msg: string) => void }} options.log logger
 * @param {ReturnType<typeof procReader>} [options.proc] /proc, replaceable in tests
 * @param {() => number} [options.now] clock
 * @param {number} [options.uid] user of ioBroker (this process)
 * @param {number} [options.ticksPerSecond] clock ticks of /proc/<pid>/stat
 * @returns {{ sample: () => void, sampleInstances: (loads: Record<string, number>) => void, findings: (formatTime: (ts: number) => string) => { findings: import('./types').SecurityFinding[], notChecked: string[] }, save: () => void, available: boolean }} the watch
 */
function createBehaviourWatch(options) {
    const proc = options.proc || procReader();
    const now = options.now || Date.now;
    const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
    const ticks = options.ticksPerSecond || 100;
    const available = proc.read('net/tcp') !== null;
    const file = () => path.join(options.dataDir(), STATE_FILE);
    const [firstEphemeral, lastEphemeral] = ephemeralPorts(proc.read('sys/net/ipv4/ip_local_port_range'));
    /**
     * A UDP socket of a client looks like a listening one in /proc, with a new port from this range each time.
     *
     * @param {string} proto "tcp" or "udp"
     * @param {number} port local port
     * @returns {boolean} true when the port says nothing about a service
     */
    const isClientPort = (proto, port) => proto === 'udp' && port >= firstEphemeral && port <= lastEphemeral;

    /**
     * A TCP port the system gave to a program that asked for none: another one after every start.
     *
     * @param {string} key key of a listener ("tcp/54995", "tcp/54995 on 127.0.0.1")
     * @returns {string | null} protocol and address, null for a port that was chosen
     */
    const changingPort = key => {
        const m = /^tcp\/(\d+)(.*)$/.exec(key);
        return m && Number(m[1]) >= firstEphemeral && Number(m[1]) <= lastEphemeral ? `tcp${m[2]}` : null;
    };

    const state = load();
    /** pid -> { name, ticks, at } of the last sample, for the load */
    let lastCpu = new Map();
    /** time of the last sample of the instance loads */
    let lastInstances = 0;
    /** processes of the ioBroker user whose sockets the system did not show in the last sample */
    let hidden = new Set();
    let dirty = false;

    /**
     * Remember the load of a process: from when it is high, until when.
     *
     * @param {string} name process
     * @param {number} percent load, percent of one core
     * @param {number} from start of the measured time
     * @param {number} at end of the measured time
     */
    function noteLoad(name, percent, from, at) {
        const high = state.highCpu[name];
        if (percent >= HIGH_CPU) {
            if (!high) {
                state.highCpu[name] = { since: from, last: at, percent: Math.round(percent) };
            } else {
                high.last = at;
                high.percent = Math.round(percent);
            }
            dirty = true;
        } else if (high) {
            delete state.highCpu[name];
            dirty = true;
        }
    }

    /**
     * Forget the high load of the processes that are no longer there.
     *
     * @param {Set<string>} running names of the processes now
     */
    function forgetEnded(running) {
        for (const name of Object.keys(state.highCpu)) {
            if (!running.has(name)) {
                delete state.highCpu[name];
                dirty = true;
            }
        }
    }

    function load() {
        try {
            const s = JSON.parse(fs.readFileSync(file(), 'utf8'));
            if (s?.v === STATE_VERSION) {
                return {
                    v: STATE_VERSION,
                    since: Number(s.since) || now(),
                    samples: Number(s.samples) || 0,
                    // up to 0.16.2 the ports of UDP clients were kept too
                    listeners: Object.fromEntries(
                        Object.entries(Object(s.listeners)).filter(([key]) => {
                            const m = /^(tcp|udp)\/(\d+)/.exec(key);
                            return !m || !isClientPort(m[1], Number(m[2]));
                        }),
                    ),
                    remotes: Object(s.remotes),
                    processes: Object(s.processes),
                    mining: readMining(s.mining),
                    highCpu: Object(s.highCpu),
                    merged: s.merged === true,
                };
            }
        } catch {
            // first start
        }
        return {
            v: STATE_VERSION,
            since: now(),
            samples: 0,
            listeners: {},
            remotes: {},
            processes: {},
            mining: {},
            highCpu: {},
            merged: true,
        };
    }

    /**
     * The changing ports of a process that are no longer open, the oldest first.
     *
     * @param {string} name process
     * @param {string} address protocol and address (changingPort)
     * @param {Set<string>} open keys of the listeners open now
     * @returns {string[]} keys
     */
    function closedPorts(name, address, open) {
        return Object.keys(state.listeners)
            .filter(k => !open.has(k) && state.listeners[k].process === name && changingPort(k) === address)
            .sort((a, b) => state.listeners[a].first - state.listeners[b].first);
    }

    /**
     * A listener takes the place of one that was closed: the time and the id of the finding stay those of the first.
     *
     * @param {string} key key of the open listener
     * @param {string} closed key of the closed one
     */
    function replacePort(key, closed) {
        const old = state.listeners[closed];
        delete state.listeners[closed];
        const known = state.listeners[key];
        if (!known || old.first <= known.first) {
            state.listeners[key] = { ...old, id: old.id || closed };
        }
        dirty = true;
    }

    /**
     * Remember the listeners of a sample. A program that gets another port from the system after every start is one
     * finding, not one per start: its new port takes the place of one that was closed. A port in addition to those
     * that are open is new.
     *
     * @param {Map<string, { owner: string, known: boolean, everywhere: boolean }>} open listeners open now
     * @param {Set<string>} renamed programs whose ports were kept under the name of the loader until now
     * @param {number} at time of the sample
     */
    function noteListeners(open, renamed, at) {
        const keys = new Set(open.keys());
        for (const [key, l] of open) {
            const known = state.listeners[key];
            if (known) {
                if (l.known && known.process !== l.owner) {
                    // the port of another program: its history is not the one of this program
                    delete known.id;
                    known.process = l.owner;
                    dirty = true;
                }
                continue;
            }
            const address = changingPort(key);
            const [closed] =
                address && l.known && !INTERPRETER.test(l.owner) ? closedPorts(l.owner, address, keys) : [];
            if (closed) {
                replacePort(key, closed);
            } else {
                state.listeners[key] = { first: at, process: l.owner, everywhere: l.everywhere };
                dirty = true;
            }
        }
        // up to 0.16.6 every start left a port behind: join them once
        for (const [key, l] of open) {
            const address = changingPort(key);
            if (address && l.known && !INTERPRETER.test(l.owner) && (!state.merged || renamed.has(l.owner))) {
                closedPorts(l.owner, address, keys).forEach(closed => replacePort(key, closed));
            }
        }
        if (!state.merged) {
            state.merged = true;
            dirty = true;
        }
    }

    /**
     * Up to 0.16.6 a program started through the dynamic loader had the name of the loader: give what is kept for it
     * to the program.
     *
     * @param {string} loader name of the loader
     * @param {string} name name of the program
     * @returns {boolean} true when something was kept for the loader
     */
    function renameLoader(loader, name) {
        let found = false;
        for (const l of Object.values(state.listeners)) {
            if (l.process === loader) {
                l.process = name;
                found = true;
            }
        }
        for (const kept of [state.processes, state.remotes]) {
            if (kept[loader]) {
                kept[name] ??= kept[loader];
                delete kept[loader];
                found = true;
            }
        }
        dirty ||= found;
        return found;
    }

    /**
     * The processes of /proc that can be read: pid -> name, user, CPU ticks, sockets.
     *
     * @returns {Map<string, { name: string, loader: string, uid: number, ticks: number, sockets: string[] }>} processes
     */
    function processes() {
        const found = new Map();
        hidden = new Set();
        for (const pid of proc.pids()) {
            const status = proc.read(`${pid}/status`);
            const stat = proc.read(`${pid}/stat`);
            if (!status || !stat) {
                continue;
            }
            const owner = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1] ?? -1);
            // fields after the name in parentheses: utime is the 14th, stime the 15th field
            const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            const used = Number(fields[11]) + Number(fields[12]);
            const cmdline = proc.read(`${pid}/cmdline`);
            const name = processName(cmdline, proc.read(`${pid}/comm`));
            const own = owner === uid ? proc.sockets(pid) : [];
            if (!own) {
                hidden.add(name);
            }
            found.set(pid, {
                name,
                loader: withoutLoader(cmdline).loader,
                uid: owner,
                ticks: Number.isFinite(used) ? used : 0,
                sockets: own ?? [],
            });
        }
        return found;
    }

    return {
        available,

        /** Take one sample of ports, connections and processes. */
        sample() {
            if (!available) {
                return;
            }
            const at = now();
            const all = processes();
            const byInode = new Map();
            /** programs whose ports were kept under the name of the loader */
            const renamed = new Set();
            for (const [pid, p] of all) {
                if (p.loader && renameLoader(p.loader, p.name)) {
                    renamed.add(p.name);
                }
                for (const inode of p.sockets) {
                    byInode.set(inode, pid);
                }
            }
            const sockets = [
                ...parseSockets(proc.read('net/tcp'), 'tcp'),
                ...parseSockets(proc.read('net/tcp6'), 'tcp'),
                ...parseSockets(proc.read('net/udp'), 'udp'),
                ...parseSockets(proc.read('net/udp6'), 'udp'),
            ];
            /** the listeners open now: key -> their process, and whether it is known or only the user */
            const open = new Map();
            for (const s of sockets) {
                const pid = byInode.get(s.inode);
                const owner = pid ? all.get(pid).name : s.uid === uid ? UNKNOWN_OWNER : `user ${s.uid}`;
                const listening =
                    (s.proto === 'tcp' && s.state === TCP_LISTEN) ||
                    (s.proto === 'udp' && s.state === UDP_UNCONNECTED && s.localPort > 0);
                if (listening) {
                    if (isClientPort(s.proto, s.localPort)) {
                        continue;
                    }
                    const all4 = s.local === '0.0.0.0' || s.local === '::';
                    const key = `${s.proto}/${s.localPort}${all4 ? '' : ` on ${s.local}`}`;
                    if (pid || !open.has(key)) {
                        open.set(key, { owner, known: Boolean(pid), everywhere: all4 });
                    }
                    continue;
                }
                if (s.proto !== 'tcp' || s.state !== TCP_ESTABLISHED || isLocalAddress(s.remote)) {
                    continue;
                }
                // whose connection it is cannot be seen for a hidden process; a port of mining pools counts anyway
                if (!pid && !(hidden.size && s.uid === uid)) {
                    continue;
                }
                const name = pid ? all.get(pid).name : UNKNOWN_OWNER;
                const net = networkOf(s.remote);
                const mining = MINING_PORTS.has(s.remotePort) ? miningKey(name, net, s.remotePort) : '';
                if (mining && !state.mining[mining]) {
                    state.mining[mining] = at;
                    dirty = true;
                }
                if (!pid) {
                    continue;
                }
                const remotes = (state.remotes[name] ??= {});
                if (!remotes[net] && Object.keys(remotes).length < MAX_REMOTES) {
                    remotes[net] = { first: at, example: `${s.remote}:${s.remotePort}` };
                    dirty = true;
                }
            }
            noteListeners(open, renamed, at);
            // processes of the ioBroker user, and their load since the last sample
            const cpu = new Map();
            for (const [pid, p] of all) {
                if (p.uid !== uid) {
                    continue;
                }
                if (!state.processes[p.name]) {
                    state.processes[p.name] = at;
                    dirty = true;
                }
                const before = lastCpu.get(pid);
                cpu.set(pid, { name: p.name, ticks: p.ticks, at });
                if (!before || before.name !== p.name || at <= before.at) {
                    continue;
                }
                noteLoad(p.name, ((p.ticks - before.ticks) / ticks / ((at - before.at) / 1000)) * 100, before.at, at);
            }
            // a process that ended is no longer at a high load
            forgetEnded(new Set([...cpu.values()].map(c => c.name)));
            lastCpu = cpu;
            state.samples++;
        },

        /**
         * Without /proc: one sample of the CPU load of the instances of this host, as js-controller writes it
         * (system.adapter.<instance>.cpu). With /proc the load comes from there and this does nothing.
         *
         * @param {Record<string, number>} loads process name ("io.telegram.0") -> percent of one core
         */
        sampleInstances(loads) {
            if (available) {
                return;
            }
            const at = now();
            for (const [name, percent] of Object.entries(loads)) {
                if (lastInstances && Number.isFinite(percent)) {
                    noteLoad(name, percent, lastInstances, at);
                }
            }
            forgetEnded(new Set(Object.keys(loads)));
            lastInstances = at;
            state.samples++;
        },

        /**
         * The findings of the behaviour so far.
         *
         * @param {(ts: number) => string} formatTime local time
         * @returns {{ findings: import('./types').SecurityFinding[], notChecked: string[] }} findings, and what is not checked yet
         */
        findings(formatTime) {
            const findings = [];
            const notChecked = [];
            if (!available) {
                notChecked.push(
                    'ports, connections and processes other than the instances: only on Linux (/proc); the CPU load of the instances is watched',
                );
            }
            if (!state.samples) {
                notChecked.push('behaviour (ports, connections, CPU): no sample yet');
                return { findings, notChecked };
            }
            if (hidden.size) {
                const names = [...hidden].sort();
                notChecked.push(
                    `new addresses of outgoing connections of ${names.length} process(es) of the ioBroker user: the system does not let pi-agent see their sockets, only ports of mining pools are checked (${names.slice(0, 10).join(', ')}${names.length > 10 ? ', …' : ''})`,
                );
            }
            const at = now();
            const learned = ms => !available || at - state.since >= ms;
            const fresh = (first, learn) => first - state.since >= learn && at - first <= REPORT_MS;
            if (!learned(LEARN_PORTS_MS)) {
                notChecked.push(
                    `new ports and processes: learning what is usual until ${formatTime(state.since + LEARN_PORTS_MS)}`,
                );
            }
            if (!learned(LEARN_REMOTES_MS)) {
                notChecked.push(
                    `new addresses of outgoing connections: learning what is usual until ${formatTime(state.since + LEARN_REMOTES_MS)}`,
                );
            }
            for (const [key, l] of Object.entries(state.listeners)) {
                if (!fresh(l.first, LEARN_PORTS_MS)) {
                    continue;
                }
                findings.push({
                    severity: l.everywhere ? 'medium' : 'note',
                    kind: 'new port',
                    adapter: String(l.process),
                    package: '',
                    version: '',
                    id: `port ${l.id || key}`,
                    detail: `${l.process} listens on ${key}${l.everywhere ? ' (all interfaces, reachable from the network)' : ''} since ${formatTime(l.first)}; ${l.id ? `the port changes with every start, first seen as ${l.id}` : 'this port was not open before'}`,
                    fix: 'Fine if you installed or configured something that opens it; otherwise find out which adapter or service it is and stop it',
                });
            }
            for (const [name, first] of Object.entries(state.processes)) {
                if (!fresh(Number(first), LEARN_PROCESSES_MS) || USUAL_PROCESS.test(name)) {
                    continue;
                }
                findings.push({
                    severity: 'note',
                    kind: 'new process',
                    adapter: name,
                    package: '',
                    version: '',
                    id: `process ${name}`,
                    detail: `A process "${name}" of the ioBroker user runs since ${formatTime(Number(first))}; it was not seen before`,
                    fix: 'Fine if an adapter needs it (a converter, a player, a script); otherwise find out which adapter started it',
                });
            }
            for (const [name, remotes] of Object.entries(state.remotes)) {
                const fresh_ = Object.entries(Object(remotes)).filter(([, r]) =>
                    fresh(Number(r.first), LEARN_REMOTES_MS),
                );
                if (!fresh_.length) {
                    continue;
                }
                findings.push({
                    severity: 'note',
                    kind: 'new connection',
                    adapter: name,
                    package: '',
                    version: '',
                    id: `connections ${name}`,
                    detail: `${name} connected to ${fresh_.length} network(s) it did not talk to before: ${fresh_
                        .slice(0, 5)
                        .map(([net, r]) => `${r.example} (${net}, ${formatTime(Number(r.first))})`)
                        .join(', ')}${fresh_.length > 5 ? ', …' : ''}`,
                    fix: 'Usual after an update or when a cloud service moves; look closer when the adapter should not talk to the internet at all',
                });
            }
            for (const [key, first] of Object.entries(state.mining)) {
                if (at - Number(first) > REPORT_MS) {
                    continue;
                }
                findings.push({
                    severity: 'high',
                    kind: 'suspicious connection',
                    adapter: key.split(' -> ')[0],
                    package: '',
                    version: '',
                    id: `mining port ${key}`,
                    detail: `${key} (${formatTime(Number(first))}): a port that mining pools use. A miner sends the work of the CPU there`,
                    fix: 'Find out which adapter or script this process belongs to; if you do not know the address, stop it and treat the host as compromised',
                });
            }
            for (const [name, high] of Object.entries(state.highCpu)) {
                if (high.last - high.since < HIGH_CPU_MS) {
                    continue;
                }
                const minutes = Math.round((high.last - high.since) / 60_000);
                const adapterProcess = /^io\./.test(name);
                findings.push({
                    severity: adapterProcess ? 'medium' : 'high',
                    kind: 'high load',
                    adapter: name,
                    package: '',
                    version: '',
                    id: `cpu ${name}`,
                    detail: `${name} runs at about ${high.percent} % of a CPU core for ${minutes} min (since ${formatTime(high.since)}). ${adapterProcess ? 'An adapter stuck in a loop looks like this, and so does a miner' : 'A process of the ioBroker user that is not an adapter: a miner looks like this'}`,
                    fix: adapterProcess
                        ? 'Look at the log of this instance; restart it, and if the load comes back without a reason, check what it does'
                        : 'Find out what this process is and which adapter started it; stop it if you do not know it',
                });
            }
            return { findings, notChecked };
        },

        /** Write the state when it changed. */
        save() {
            if (!dirty) {
                return;
            }
            try {
                fs.mkdirSync(options.dataDir(), { recursive: true });
                fs.writeFileSync(`${file()}.tmp`, JSON.stringify(state));
                fs.renameSync(`${file()}.tmp`, file());
                dirty = false;
            } catch (e) {
                options.log.debug(`Security check: behaviour not saved: ${e.message}`);
            }
        },
    };
}

module.exports = {
    STATE_FILE,
    procReader,
    procAddress,
    parseSockets,
    isLocalAddress,
    networkOf,
    processName,
    createBehaviourWatch,
};
