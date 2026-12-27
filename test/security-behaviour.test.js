'use strict';

// security_check, stage 3 (lib/security-behaviour.js): ports, connections and CPU from /proc, after learning.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    STATE_FILE,
    procAddress,
    parseSockets,
    isLocalAddress,
    networkOf,
    processName,
    createBehaviourWatch,
} = require('../lib/security-behaviour');

const HOUR = 3_600_000;
const START = Date.parse('2026-12-09T10:00:00Z');
const UID = 1001;
const HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';

/** A line of /proc/net/tcp: addresses as hex, port, state, uid, inode. */
const line = (local, remote, state, uid, inode) =>
    `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 ${inode} 1 0 100 0 0 10 0`;
/** 0.0.0.0:8081 */
const ANY_8081 = '00000000:1F91';
/** 127.0.0.1:9000 */
const LOCAL_9000 = '0100007F:2328';

/**
 * A /proc that a test changes between samples.
 *
 * @returns {{ proc: any, world: { tcp: string[], udp: string[], procs: Record<string, { name: string, uid: number, ticks: number, sockets: string[], hidden?: boolean }>, range: string | null } }} fake
 */
function fakeProc() {
    const world = { tcp: [], udp: [], procs: {}, range: null };
    const proc = {
        read: rel => {
            if (rel === 'net/tcp') {
                return [HEADER, ...world.tcp].join('\n');
            }
            if (rel === 'net/udp') {
                return [HEADER, ...world.udp].join('\n');
            }
            if (rel.startsWith('net/')) {
                return HEADER;
            }
            if (rel === 'sys/net/ipv4/ip_local_port_range') {
                return world.range ?? null;
            }
            const [pid, file] = rel.split('/');
            const p = world.procs[pid];
            if (!p) {
                return null;
            }
            if (file === 'status') {
                return `Name:\tx\nUid:\t${p.uid}\t${p.uid}\t${p.uid}\t${p.uid}\n`;
            }
            if (file === 'stat') {
                return `${pid} (${p.name}) S 1 1 1 0 -1 4194560 0 0 0 0 ${p.ticks} 0 0 0 20 0 1 0`;
            }
            if (file === 'cmdline') {
                return `${p.name}\0`;
            }
            return null;
        },
        pids: () => Object.keys(world.procs),
        sockets: pid => (world.procs[pid]?.hidden ? null : (world.procs[pid]?.sockets ?? [])),
    };
    return { proc, world };
}

function watchOf(fake, clock) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-beh-'));
    return createBehaviourWatch({
        dataDir: () => dir,
        log: { debug: () => {} },
        proc: fake.proc,
        now: () => clock.now,
        uid: UID,
        ticksPerSecond: 100,
    });
}

const fmt = ts => new Date(ts).toISOString().slice(0, 16);

test('addresses of /proc/net: IPv4, IPv6, mapped IPv4; local addresses and networks', () => {
    assert.equal(procAddress('0100007F'), '127.0.0.1');
    assert.equal(procAddress('0101A8C0'), '192.168.1.1');
    assert.equal(procAddress('00000000000000000000000001000000'), '::1');
    assert.equal(procAddress('0000000000000000FFFF00000101A8C0'), '192.168.1.1');
    assert.equal(procAddress('B80D0120000000000000000001000000'), '2001:db8::1');
    assert.equal(isLocalAddress('192.168.1.15'), true);
    assert.equal(isLocalAddress('fd00::1'), true);
    assert.equal(isLocalAddress('142.250.74.46'), false);
    assert.equal(networkOf('142.250.74.46'), '142.250.74.0/24');
    assert.equal(networkOf('2a00:1450:4001:81c::200e'), '2a00:1450:4001::/48');
    const [s] = parseSockets([HEADER, line(ANY_8081, '00000000:0000', '0A', UID, '111')].join('\n'), 'tcp');
    assert.deepEqual([s.local, s.localPort, s.state, s.uid, s.inode], ['0.0.0.0', 8081, '0A', UID, '111']);
});

test('process names: adapter titles, node scripts, commands', () => {
    assert.equal(processName('io.telegram.0\0', 'node'), 'io.telegram.0');
    assert.equal(processName('iobroker.js-controller\0', 'node'), 'iobroker.js-controller');
    assert.equal(processName('/usr/bin/node\0/opt/x/worker.js\0', 'node'), 'node worker.js');
    assert.equal(processName('/tmp/.x/xmrig\0-o\0pool\0', 'xmrig'), 'xmrig');
    assert.equal(processName('', 'kworker'), 'kworker');
    // started through the dynamic loader
    const ld = '/data/glibc/ld-linux-x86-64.so.2\0';
    assert.equal(processName(`${ld}--library-path\0/data/glibc\0--argv0\0/x/a\0/x/soloist\0-n\0y\0`, 'ld'), 'soloist');
    assert.equal(processName('/lib/ld-musl-x86_64.so.1\0--library-path=/x\0/x/tool\0', 'ld'), 'tool');
    assert.equal(processName(`${ld}--inhibit-cache\0/usr/bin/node\0/opt/worker.js\0`, 'ld'), 'node worker.js');
    assert.equal(processName(ld, 'ld'), 'ld-linux-x86-64.so.2');
});

test('stage 3: nothing is new while learning; a new port on all interfaces and a new process after', () => {
    const clock = { now: START };
    const fake = fakeProc();
    fake.world.procs['10'] = { name: 'io.admin.0', uid: UID, ticks: 0, sockets: ['111'] };
    fake.world.tcp.push(line(ANY_8081, '00000000:0000', '0A', UID, '111'));
    const watch = watchOf(fake, clock);
    watch.sample();
    let result = watch.findings(fmt);
    assert.deepEqual(result.findings, []);
    assert.ok(result.notChecked.some(n => /^new ports and processes: learning what is usual until/.test(n)));

    // after the learning day: a new port and a new process
    clock.now = START + 25 * HOUR;
    fake.world.procs['20'] = { name: 'io.evil.0', uid: UID, ticks: 0, sockets: ['222', '333'] };
    fake.world.procs['30'] = { name: 'helper', uid: UID, ticks: 0, sockets: [] };
    fake.world.tcp.push(line('00000000:115C', '00000000:0000', '0A', UID, '222'));
    fake.world.tcp.push(line(LOCAL_9000, '00000000:0000', '0A', UID, '333'));
    watch.sample();
    result = watch.findings(fmt);
    const by = kind => result.findings.filter(f => f.kind === kind).map(f => [f.severity, f.adapter, f.id]);
    assert.deepEqual(by('new port'), [
        ['medium', 'io.evil.0', 'port tcp/4444'],
        ['note', 'io.evil.0', 'port tcp/9000 on 127.0.0.1'],
    ]);
    assert.deepEqual(by('new process'), [['note', 'helper', 'process helper']]);
    assert.ok(!result.notChecked.some(n => /ports and processes/.test(n)));

    // a week later they are usual
    clock.now = START + 25 * HOUR + 8 * 24 * HOUR;
    watch.sample();
    assert.equal(watch.findings(fmt).findings.filter(f => f.kind === 'new port').length, 0);
});

test('stage 3: connections to a mining port at once, new networks after a week of learning', () => {
    const clock = { now: START };
    const fake = fakeProc();
    fake.world.procs['10'] = { name: 'io.cloud.0', uid: UID, ticks: 0, sockets: ['500', '501'] };
    // 142.250.74.46:443 and 51.15.1.2:3333
    fake.world.tcp.push(line('0F01A8C0:C350', '2E4AFA8E:01BB', '01', UID, '500'));
    fake.world.tcp.push(line('0F01A8C0:C351', '02010F33:0D05', '01', UID, '501'));
    const watch = watchOf(fake, clock);
    watch.sample();
    const first = watch.findings(fmt).findings;
    assert.deepEqual(
        first.map(f => [f.severity, f.kind, f.adapter]),
        [['high', 'suspicious connection', 'io.cloud.0']],
    );
    assert.match(first[0].detail, /51\.15\.1\.0\/24 port 3333/);
    // another server of the same network is the same finding, so an accepted one stays accepted
    fake.world.tcp.push(line('0F01A8C0:C353', '03010F33:0D05', '01', UID, '501'));
    watch.sample();
    assert.deepEqual(watch.findings(fmt).findings, first);

    // after the week: a network the process did not talk to before
    clock.now = START + 8 * 24 * HOUR;
    fake.world.tcp = [line('0F01A8C0:C352', '08080808:01BB', '01', UID, '500')];
    watch.sample();
    const later = watch.findings(fmt).findings.filter(f => f.kind === 'new connection');
    assert.equal(later.length, 1);
    assert.match(later[0].detail, /8\.8\.8\.8:443 \(8\.8\.8\.0\/24/);
});

test('stage 3: port 8888 of the Homematic IP cloud is no mining pool, but only for hmip and its network', () => {
    const fake = fakeProc();
    fake.world.procs['10'] = { name: 'io.hmip.0', uid: UID, ticks: 0, sockets: ['500', '501'] };
    fake.world.procs['11'] = { name: 'io.other.0', uid: UID, ticks: 0, sockets: ['502'] };
    // hmip -> 62.113.249.171:8888 and 51.15.1.2:8888, another adapter -> 62.113.249.171:8888
    fake.world.tcp.push(line('0F01A8C0:C350', 'ABF9713E:22B8', '01', UID, '500'));
    fake.world.tcp.push(line('0F01A8C0:C351', '02010F33:22B8', '01', UID, '501'));
    fake.world.tcp.push(line('0F01A8C0:C352', 'ABF9713E:22B8', '01', UID, '502'));
    const watch = watchOf(fake, { now: START });
    watch.sample();
    assert.deepEqual(
        watch.findings(fmt).findings.map(f => f.id),
        ['mining port io.hmip.0 -> 51.15.1.0/24 port 8888', 'mining port io.other.0 -> 62.113.249.0/24 port 8888'],
    );
});

test('stage 3: kept mining connections of 0.16.1 and older: known services dropped, addresses joined by network', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-beh-'));
    fs.writeFileSync(
        path.join(dir, STATE_FILE),
        JSON.stringify({
            v: 1,
            since: START - 30 * 24 * HOUR,
            samples: 5,
            mining: {
                'io.hmip.0 -> 62.113.249.171:8888': START - HOUR,
                'io.x.0 -> 1.2.3.5:3333': START - HOUR,
                'io.x.0 -> 1.2.3.4:3333': START - 2 * HOUR,
                'io.x.0 -> 2001:db8:1::5:3333': START - HOUR,
            },
        }),
    );
    const open = () =>
        createBehaviourWatch({
            dataDir: () => dir,
            log: { debug: () => {} },
            proc: fakeProc().proc,
            now: () => START,
            uid: UID,
            ticksPerSecond: 100,
        });
    const found = open().findings(fmt).findings;
    assert.deepEqual(
        found.map(f => f.id),
        ['mining port io.x.0 -> 1.2.3.0/24 port 3333', 'mining port io.x.0 -> 2001:db8:1::/48 port 3333'],
    );
    assert.ok(found[0].detail.includes(fmt(START - 2 * HOUR)), 'the earliest time');
});

test('stage 3: the changing ports of UDP clients are no new ports; a fixed UDP port and TCP in that range are', () => {
    const udp = port => line(`00000000:${port.toString(16).toUpperCase()}`, '00000000:0000', '07', UID, '0');
    const ports = range => {
        const clock = { now: START };
        const fake = fakeProc();
        fake.world.range = range;
        const watch = watchOf(fake, clock);
        watch.sample();
        clock.now = START + 25 * HOUR;
        fake.world.udp = [udp(5353), udp(20000), udp(33395), udp(60999), udp(61000)];
        fake.world.tcp = [line('00000000:8273', '00000000:0000', '0A', UID, '0')];
        watch.sample();
        return watch
            .findings(fmt)
            .findings.map(f => f.id)
            .sort();
    };
    assert.deepEqual(ports(null), ['port tcp/33395', 'port udp/20000', 'port udp/5353', 'port udp/61000']);
    assert.deepEqual(
        ports('15000\t61000\n'),
        ['port tcp/33395', 'port udp/5353'],
        'the range of the host when it was changed',
    );
});

test('stage 3: the UDP client ports kept by 0.16.2 and older are dropped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-beh-'));
    const port = { first: START - HOUR, process: 'ioBroker user', everywhere: true };
    fs.writeFileSync(
        path.join(dir, STATE_FILE),
        JSON.stringify({
            v: 1,
            since: START - 30 * 24 * HOUR,
            samples: 5,
            listeners: { 'udp/33395': port, 'udp/40000 on 192.168.1.2': port, 'udp/5353': port, 'tcp/40000': port },
        }),
    );
    const watch = createBehaviourWatch({
        dataDir: () => dir,
        log: { debug: () => {} },
        proc: fakeProc().proc,
        now: () => START,
        uid: UID,
        ticksPerSecond: 100,
    });
    assert.deepEqual(
        watch.findings(fmt).findings.map(f => f.id),
        ['port udp/5353', 'port tcp/40000'],
    );
});

/** A TCP listener on all interfaces, or on 127.0.0.1. */
const listen = (port, inode, address = '00000000') =>
    line(`${address}:${port.toString(16).toUpperCase().padStart(4, '0')}`, '00000000:0000', '0A', UID, inode);
const portsOf = watch =>
    watch
        .findings(fmt)
        .findings.filter(f => f.kind === 'new port')
        .map(f => `${f.adapter} ${f.id}`)
        .sort();

test('stage 3: a program that gets another port after every start is one finding, for a week', () => {
    const clock = { now: START };
    const fake = fakeProc();
    const { world } = fake;
    const watch = watchOf(fake, clock);
    watch.sample();
    const run = (hours, name, ...ports) => {
        clock.now = START + hours * HOUR;
        world.procs = { [100 + hours]: { name, uid: UID, ticks: 0, sockets: ports.map(String) } };
        world.tcp = ports.map(p => listen(p, String(p)));
        watch.sample();
    };
    run(25, 'soloist', 34459);
    assert.deepEqual(portsOf(watch), ['soloist port tcp/34459']);
    run(49, 'soloist'); // stopped
    run(50, 'soloist', 38299);
    assert.deepEqual(portsOf(watch), ['soloist port tcp/34459'], 'the same finding, so it is not new again');
    assert.match(
        watch.findings(fmt).findings.find(f => f.kind === 'new port').detail,
        /listens on tcp\/38299 .*2026-12-10T11:00; the port changes with every start, first seen as tcp\/34459/,
    );

    run(51, 'soloist', 38299, 41727);
    assert.deepEqual(portsOf(watch), ['soloist port tcp/34459', 'soloist port tcp/41727'], 'one port more is new');
    run(52, 'soloist', 38299, 41727, 9100);
    assert.ok(portsOf(watch).includes('soloist port tcp/9100'), 'a chosen port is new');

    run(25 + 10 * 24, 'soloist', 54995);
    assert.ok(!portsOf(watch).some(p => p.startsWith('soloist port tcp/34459')), 'usual after a week');
    assert.deepEqual(portsOf(watch), []);
    run(26 + 10 * 24, 'other', 45000);
    assert.deepEqual(portsOf(watch), ['other port tcp/45000'], 'another program is new');
    run(27 + 10 * 24, 'python3', 45001);
    run(28 + 10 * 24, 'python3', 45002);
    assert.equal(portsOf(watch).filter(p => p.startsWith('python3')).length, 2, 'python3 may be any script');
});

test('stage 3: what 0.16.6 and older kept for the loader goes to its program, its old ports are joined', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-beh-'));
    const loader = 'ld-linux-x86-64.so.2';
    const port = (days, process = loader) => ({ first: START - days * 24 * HOUR, process, everywhere: true });
    fs.writeFileSync(
        path.join(dir, STATE_FILE),
        JSON.stringify({
            v: 1,
            since: START - 30 * 24 * HOUR,
            samples: 5,
            listeners: {
                'tcp/54995': port(1),
                'tcp/38299': port(3),
                'tcp/34459': port(5),
                'tcp/40000': port(2, 'io.a.0'),
                'tcp/9090 on 127.0.0.1': { ...port(5), everywhere: false },
            },
            processes: { [loader]: START - 20 * 24 * HOUR },
            remotes: {
                [loader]: { '142.250.74.0/24': { first: START - 29 * 24 * HOUR, example: '142.250.74.46:443' } },
            },
        }),
    );
    const { proc, world } = fakeProc();
    world.procs['10'] = {
        name: `/d/${loader}\0--library-path\0/d\0/d/soloist\0-k\0secret`,
        uid: UID,
        ticks: 0,
        sockets: ['1', '2', '3'],
    };
    world.tcp = [
        listen(54995, '1'),
        listen(9090, '2', '0100007F'),
        line('0F01A8C0:C353', '2E4AFA8E:01BB', '01', UID, '3'),
    ];
    const options = {
        dataDir: () => dir,
        log: { debug: () => {} },
        proc,
        now: () => START,
        uid: UID,
        ticksPerSecond: 100,
    };
    const watch = createBehaviourWatch(options);
    watch.sample();
    const expected = ['io.a.0 port tcp/40000', 'soloist port tcp/34459', 'soloist port tcp/9090 on 127.0.0.1'];
    assert.deepEqual(portsOf(watch), expected);
    assert.equal(watch.findings(fmt).findings.length, 3, 'neither a new process nor a new connection');
    watch.save();
    const saved = fs.readFileSync(path.join(dir, STATE_FILE), 'utf8');
    assert.ok(!saved.includes('secret') && !saved.includes(loader));
    assert.deepEqual(portsOf(createBehaviourWatch(options)), expected, 'after a restart');
});

test('stage 3: processes whose sockets cannot be seen are named; a mining port is found anyway', () => {
    const fake = fakeProc();
    fake.world.procs['10'] = { name: 'io.a.0', uid: UID, ticks: 0, sockets: [], hidden: true };
    // 51.15.1.2:3333, the Homematic IP cloud, 142.250.74.46:443, and 51.15.1.2:3333 of another user
    fake.world.tcp.push(line('0F01A8C0:C351', '02010F33:0D05', '01', UID, '501'));
    fake.world.tcp.push(line('0F01A8C0:C352', 'ABF9713E:22B8', '01', UID, '502'));
    fake.world.tcp.push(line('0F01A8C0:C353', '2E4AFA8E:01BB', '01', UID, '503'));
    fake.world.tcp.push(line('0F01A8C0:C354', '02010F33:0D05', '01', 999, '504'));
    const watch = watchOf(fake, { now: START });
    watch.sample();
    const { findings, notChecked } = watch.findings(fmt);
    assert.deepEqual(
        findings.map(f => f.id),
        ['mining port ioBroker user -> 51.15.1.0/24 port 3333'],
    );
    assert.equal(notChecked.filter(n => /1 process\(es\).*\(io\.a\.0\)/.test(n)).length, 1);

    fake.world.procs['10'].hidden = false;
    watch.sample();
    assert.equal(watch.findings(fmt).notChecked.filter(n => /process\(es\)/.test(n)).length, 0);
});

test('stage 3: a long high CPU load: medium for an adapter, high for another process of the ioBroker user', () => {
    const clock = { now: START };
    const fake = fakeProc();
    fake.world.procs['10'] = { name: 'io.loop.0', uid: UID, ticks: 0, sockets: [] };
    fake.world.procs['11'] = { name: 'xmrig', uid: UID, ticks: 0, sockets: [] };
    fake.world.procs['12'] = { name: 'io.calm.0', uid: UID, ticks: 0, sockets: [] };
    fake.world.procs['13'] = { name: 'postgres', uid: 999, ticks: 0, sockets: [] };
    const watch = watchOf(fake, clock);
    watch.sample();
    // 13 samples of 5 minutes: 95 % for the two, 5 % for the calm one, other users are not looked at
    for (let i = 1; i <= 13; i++) {
        clock.now = START + i * 5 * 60_000;
        fake.world.procs['10'].ticks += 0.95 * 300 * 100;
        fake.world.procs['11'].ticks += 0.95 * 300 * 100;
        fake.world.procs['12'].ticks += 0.05 * 300 * 100;
        fake.world.procs['13'].ticks += 300 * 100;
        watch.sample();
    }
    const load = watch.findings(fmt).findings.filter(f => f.kind === 'high load');
    assert.deepEqual(
        load.map(f => [f.severity, f.adapter]),
        [
            ['medium', 'io.loop.0'],
            ['high', 'xmrig'],
        ],
    );
    assert.match(load[0].detail, /about 95 % of a CPU core for 65 min/);

    // the load goes down: no longer reported
    clock.now += 5 * 60_000;
    watch.sample();
    assert.equal(watch.findings(fmt).findings.filter(f => f.kind === 'high load').length, 0);
});

test('stage 3: the state survives a restart; without /proc it says so', () => {
    const clock = { now: START };
    const fake = fakeProc();
    fake.world.procs['10'] = { name: 'io.admin.0', uid: UID, ticks: 0, sockets: ['111'] };
    fake.world.tcp.push(line(ANY_8081, '00000000:0000', '0A', UID, '111'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-beh-'));
    const make = () =>
        createBehaviourWatch({
            dataDir: () => dir,
            log: { debug: () => {} },
            proc: fake.proc,
            now: () => clock.now,
            uid: UID,
        });
    const watch = make();
    watch.sample();
    watch.save();
    // after the restart the known port is still known: no "new port" a day later
    clock.now = START + 25 * HOUR;
    const again = make();
    again.sample();
    assert.equal(again.findings(fmt).findings.length, 0);

    const none = createBehaviourWatch({
        dataDir: () => dir,
        log: { debug: () => {} },
        proc: { read: () => null, pids: () => [], sockets: () => [] },
    });
    assert.equal(none.available, false);
    assert.match(none.findings(fmt).notChecked[0], /only on Linux/);
});

test('stage 3 without /proc (Windows, macOS): the CPU load of the instances from system.adapter.*.cpu', () => {
    const clock = { now: START };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-beh-'));
    const watch = createBehaviourWatch({
        dataDir: () => dir,
        log: { debug: () => {} },
        proc: { read: () => null, pids: () => [], sockets: () => [] },
        now: () => clock.now,
    });
    assert.equal(watch.available, false);
    watch.sample(); // nothing to read, no error
    for (let i = 0; i <= 13; i++) {
        clock.now = START + i * 5 * 60_000;
        watch.sampleInstances({ 'io.loop.0': 97, 'io.calm.0': 3 });
    }
    const result = watch.findings(fmt);
    assert.deepEqual(
        result.findings.map(f => [f.severity, f.kind, f.adapter]),
        [['medium', 'high load', 'io.loop.0']],
    );
    assert.match(result.findings[0].detail, /about 97 % of a CPU core for 65 min/);
    assert.ok(
        result.notChecked.some(n => /only on Linux \(\/proc\); the CPU load of the instances is watched/.test(n)),
    );
    assert.ok(!result.notChecked.some(n => /learning/.test(n)), 'no learning for the load');

    // a stopped instance leaves the list: no longer at a high load
    clock.now += 5 * 60_000;
    watch.sampleInstances({ 'io.calm.0': 2 });
    assert.equal(watch.findings(fmt).findings.length, 0);
});
