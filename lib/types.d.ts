// Types shared by the JavaScript sources, for the type check only.

/** A voice satellite of ioBroker.assistant that asked: where to speak and to set timers. */
export interface Voice {
    /** The assistant instance, e.g. "assistant.0". */
    instance: string;
    /** Its id in the assistant, e.g. "Gast". */
    satellite: string;
    /** The state that speaks on it, e.g. "assistant.0.satellites.Gast.tts". */
    tts: string;
    /** Language it listens in, e.g. "de". */
    language?: string;
}

/** What an instance says of itself (readHelp in lib/tools.js). */
export interface HelpRead {
    /**
     * What came: the help of a running instance (help), the described states of a web-only one (states), or why
     * none came.
     */
    status:
        'self' | 'missing' | 'states' | 'no messages' | 'not declared' | 'stopped' | 'no answer' | 'no help' | 'help';
    /** The help as the model gets it (help, states). */
    text?: string;
    /** The command names of the help, without "help" (help). */
    commands?: string[];
    /** The marks of the shared command catalog its commands follow, e.g. "media.play" (help). */
    standards?: string[];
    /** Common part of the instance object. */
    common?: Partial<ioBroker.InstanceCommon>;
    /** Whether the instance declares a help (common.supportedMessages.help). */
    declared?: boolean;
    /** How many states are described (states). */
    states?: number;
    /** Why sendTo failed (no answer). */
    error?: string;
}

/** What the tools read from the adapter at every use, and the adapter functions they call back into. */
export interface Policy {
    /** Documentation search on a RAG server (0.10.0); missing or enabled() false: no search_docs tool. */
    docs?: {
        enabled: () => boolean;
        search: (
            question: string,
            topK?: number,
        ) => Promise<{ results: Array<Record<string, unknown>>; left: number; unmatched?: number; ms: number }>;
    };
    /** States the agent may write. */
    allowlist: RegExp[];
    /** States whose write the user must confirm first (missing: none). */
    confirmList?: RegExp[];
    /** Log writes instead of executing them. */
    dryRun: boolean;
    /** IANA time zone of the house, e.g. "Europe/Berlin". */
    timeZone?: string;
    /** Extra instructions of the user. */
    instructions: string;
    /** Ask the user; resolves to "yes", "no", "timeout" or "unavailable". */
    requestConfirmation?: (request: {
        conversationId: unknown;
        id: string;
        val: unknown;
        action?: string;
    }) => Promise<string>;
    /** Send a reminder that is due; with targets (keys of jobTargets) there instead of its conversation. */
    deliverReminder?: (conversationId: unknown, text: string, voice?: Voice, targets?: string[]) => Promise<void>;
    /** Where a reminder of remind_me with "notify" goes: keys as for a job; throws when there is no such channel. */
    reminderTargets?: (conversationId: unknown, notify: string) => Promise<string[]>;
    /** The usage of the last model call of a conversation (summary after the answer, main.js compactAfterAnswer). */
    contextUsed?: (conversationId: unknown, usage: unknown) => void;
    /** Whether conversations are summarised after the answer (a context limit is set). */
    compactsAfterAnswer?: () => boolean;
    /** The voice satellite a conversation was last asked on (ioBroker.assistant 1.4.9+). */
    voiceOf?: (conversationId: unknown) => Voice | undefined;
    /** Read temperatures, percentages and wind as whole numbers in this conversation (spoken answers, checkbox). */
    roundSpoken?: (conversationId: unknown) => boolean;
    /** Set a timer with a text on a voice satellite; undefined when the assistant cannot. */
    satelliteTimer?: (
        voice: Voice,
        seconds: number,
        text: string,
    ) => Promise<{ id?: unknown; fireAt?: unknown } | undefined>;
    /** History instance to query, or "". */
    historyInstance?: () => Promise<string>;
    /** Instance of ioBroker.recorder found at the start, e.g. "recorder.0", or "": its tools exist only with one. */
    recorder?: () => string;
    /** Instances with "Restart allowed", e.g. "telegram.0". */
    restartList?: string[];
    /** Restart an instance and wait until it runs again; resolves to a text for the model. */
    restartInstance?: (instance: string) => Promise<string>;
    /**
     * What each conversation knows of the instances that describe themselves (lib/adapter-knowledge.js): the help
     * it used or read, so the instructions name the instances whose help changed since.
     */
    adapterKnowledge?: {
        used: (conversation: unknown, instance: string, stamp: string) => void;
        read: (conversation: unknown, instance: string, stamp: string) => void;
        outdated: (conversation: unknown, stamps: Map<string, string>) => string[];
    };
    /** The security check of this host (lib/security.js). */
    security?: {
        /** check with scope "quick" (no network) or "full" */
        run: (scope?: string) => Promise<SecurityReport>;
    };
    /** accepted findings of the security check */
    securityAccept?: {
        accept: (
            key: string,
            undo: boolean,
            note: string,
        ) => { key: string; kind: string; what: string; accepted: boolean };
        list: () => Array<{ key: string; kind: string; what: string; acceptedAt: string; note?: string }>;
    };
    /** stage 4 of the security check: a model without tools explains one package, file or script */
    securityReview?: {
        review: (request: {
            package?: string;
            version?: string;
            files?: string[];
            script?: string;
            question?: string;
            language?: string;
        }) => Promise<Record<string, unknown>>;
    };
    /**
     * The instances that describe themselves with a stamp of their help (lib/help-registry.js), read again when an
     * instance restarts; adapter_help updates it.
     */
    helpRegistry?: {
        stamps: () => Map<string, string>;
        set: (instance: string, stamp: string, names?: string[], marks?: string[]) => void;
        /** instance -> its command names, without "help" */
        commands?: () => Map<string, string[]>;
        standards?: () => Map<string, string[]>;
    };
    /** The long-term memory shared by all conversations. */
    memory?: {
        enabled: () => boolean;
        list: () => Array<{ id: string; text: string; ts: number }>;
        add: (fact: string) => Promise<string>;
        remove: (query: string) => Promise<string>;
    };
    /** Scripts of the javascript adapter the agent may change (lib/scripts.js). */
    scripts?: {
        /** Setting "The agent may create and change scripts". */
        allowed: () => boolean;
        /** Setting "Also change other scripts". */
        foreign: () => boolean;
        /** javascript instance of new scripts, e.g. "javascript.0". */
        instance: () => string;
        /** How long the log is watched after a start, in ms. */
        checkMs: () => number;
        /** Previous versions for revert_script. */
        history: {
            count: (id: string) => number;
            push: (id: string, source: string) => void;
            peek: (id: string) => string | undefined;
            pop: (id: string) => void;
        };
    };
    /** Watches of notify_when (lib/watches.js). */
    watches?: {
        add: (request: {
            conversationId: unknown;
            stateId: string;
            condition: string;
            value?: unknown;
            minutes?: number;
            text: string;
        }) => Promise<string>;
        list: (conversationId: unknown) => Array<{
            id: string;
            stateId: string;
            condition: string;
            value: unknown;
            forMs: number;
            text: string;
            until: number;
        }>;
        cancel: (conversationId: unknown, id: string) => Promise<boolean>;
    };
    /** Code mode is on: the instructions tell how to write a script. */
    codeMode?: boolean;
    /** Background jobs (lib/jobs.js). */
    jobs?: {
        create: (owner: unknown, request: any) => Promise<string>;
        list: () => object[];
        stop: (caller: unknown, id: unknown) => Promise<string>;
        resume: (caller: unknown, id: unknown) => Promise<string>;
        isJob: (conversationId: unknown) => boolean;
        /** The states a job speaks its answers on; [] for a conversation that is no job. */
        voiceStates: (conversationId: unknown) => string[];
    };
    /** Reminders and scheduled writes of a conversation (live tasks of the harness). */
    scheduled?: {
        tasks: (
            conversationId: unknown,
        ) => Promise<Array<{ id: string; kind: string; at: number; [key: string]: unknown }>>;
        cancel: (conversationId: unknown, id: string) => Promise<boolean>;
    };
    /** Path of the ioBroker log file, or null. */
    logFile?: () => string | null;
    /** Enabled instances of the scheduler adapter fullcalendar, e.g. ["fullcalendar.0"]. */
    schedulers?: () => string[];
    /** Updates of adapters (lib/updates.js, main.js). */
    updates?: {
        list: (withNpm?: boolean) => Promise<{
            repositories: string[];
            checkedOnNpm?: number;
            notOnNpm?: string[];
            updates: Array<Record<string, unknown>>;
        }>;
        npm: (
            adapter: unknown,
        ) => Promise<{ adapter: string; installed: string; repository: string | null; npm: string; newer: boolean }>;
        plan: (
            adapter: unknown,
            version: unknown,
            source: unknown,
        ) => Promise<{ name: string; from: string; to: string; source: string; refusal: string }>;
        run: (
            plan: { name: string; from: string; to: string; source: string },
            conversationId: unknown,
        ) => Promise<string>;
    };
}

/** One finding of the security check (lib/security.js). */
export interface SecurityFinding {
    /** critical, high, medium, low or note */
    severity: string;
    /** malicious package, vulnerable package, origin, configuration, changed files, install script, new or script */
    kind: string;
    /** the adapter or instance it concerns */
    adapter: string;
    /** package name, or "" */
    package: string;
    /** installed version, or "" */
    version: string;
    /** OSV id or the name of the check */
    id: string;
    /** what was found */
    detail: string;
    /** what to do */
    fix: string;
    /** not found in the last check */
    new?: boolean;
    /** key of the finding, to accept it (security_accept) */
    key?: string;
}

/** The answer of the security check (lib/security.js). */
export interface SecurityReport {
    /** the checked host */
    host: string;
    /** quick or full */
    scope: string;
    /** local time of the check, e.g. "2026-12-09 00:49 (Europe/Berlin)" */
    checkedAt: string;
    /** local time of the check before, the one "new" is counted against */
    lastCheck?: string;
    /** no check before: nothing is marked new, the baseline is taken now */
    firstCheck?: boolean;
    /** findings marked new */
    newFindings: number;
    /** packages in the inventory */
    packages: number;
    /** adapters of this host */
    adapters: number;
    /** findings per severity */
    counts: Record<string, number>;
    /** the worst first, a limited number */
    findings: SecurityFinding[];
    /** findings left out */
    more?: number;
    /** findings the administrator accepted: left out of the findings and the counts */
    accepted?: number;
    /** what could not be checked */
    notChecked: string[];
    /** what the check cannot do */
    limit: string;
}

/** Hashes of the code files of one package (lib/security-watch.js). */
export interface PackageDigest {
    /** version and lockfile integrity: a new one is a new baseline */
    key: string;
    /** path in the package -> [size, mtime (ms), sha256 or "" when too big to hash] */
    files: Record<string, [number, number, string]>;
    /** for the files that differ from the baseline, what they were then ("" when the file was not there) */
    base?: Record<string, string>;
}

/** The state of the last security check (lib/security-watch.js). */
export interface WatchState {
    /** format */
    v: number;
    /** time of the check (ms) */
    at: number;
    /** path in package-lock.json -> digest */
    packages: Record<string, PackageDigest>;
    /** adapter -> version */
    adapters: Record<string, string>;
    /** name@version of the packages with an install script */
    installScripts: string[];
    /** script id -> hash of its source */
    scripts: Record<string, string>;
    /** key of a finding -> its kind */
    seen: Record<string, string>;
    /** key of a finding -> when and why the administrator accepted it */
    accepted: Record<string, AcceptedFinding>;
}

/** A finding the administrator accepted: no warning for it until it changes (a new version is a new finding). */
export interface AcceptedFinding {
    /** when (ms) */
    at: number;
    /** kind of the finding */
    kind: string;
    /** package and version, or the adapter */
    what: string;
    /** why, in the words of the user */
    note?: string;
}

/** A vulnerability record of OSV.dev, as far as the security check reads it. */
export interface OsvRecord {
    /** e.g. MAL-2026-1234 or GHSA-… */
    id?: unknown;
    /** one line */
    summary?: unknown;
    /** longer text */
    details?: unknown;
    /** GitHub: { severity: "HIGH" } */
    database_specific?: unknown;
    /** [{ type: "CVSS_V3", score: "<vector>" }] */
    severity?: unknown;
    /** [{ package: { name }, ranges: [{ events: [{ introduced }, { fixed }] }] }] */
    affected?: unknown;
}
