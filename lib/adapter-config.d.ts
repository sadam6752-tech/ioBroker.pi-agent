// Native configuration of pi-agent (io-package.json "native"), for the type check of the JavaScript sources.
declare global {
    namespace ioBroker {
        interface AdapterConfig {
            provider: string;
            modelId: string;
            /** Endpoint of an OpenAI-compatible server (provider "custom") since 0.3.0. */
            baseUrl: string;
            /** Where the API key comes from since 0.3.0: this instance, the central credential store or (0.5.0) the system-wide AI settings of admin. */
            keySource: 'adapter' | 'central' | 'system';
            apiKey: string;
            /** Credential of the central credential store (system.credentials.*) when keySource is "central". */
            credentialId: string;
            /** Table "Write permissions" since 0.1.0. */
            writeRules: Array<{ scope: string; write: boolean; confirm: boolean; jobs?: boolean; restart?: boolean }>;
            writeAllow: string;
            instructions: string;
            dryRun: boolean;
            /** Facts kept across all conversations (tools remember and forget) since 0.6.0. */
            longTermMemory: boolean;
            codeMode: boolean;
            requestsPerMinute: number;
            dailyTokens: number;
            /** Upper limit for the context of a request in tokens, 0 = the window of the model (lib/context-size.js). */
            contextTokens: number;
            /** Messenger instances (telegram, max) since 0.1.0: one row per instance. */
            messengers: Array<{
                enabled?: boolean;
                instance: string;
                users: string;
                prefix: string;
                voice?: boolean;
                photos?: boolean;
            }>;
            /** Speech recognition of voice messages since 0.9.0: "" off, "server" (OpenAI-compatible URL) or "openrouter". */
            speechService: '' | 'server' | 'openrouter';
            speechBaseUrl: string;
            speechModel: string;
            speechApiKey: string;
            /** Two letters; empty: detected for every message. */
            speechLanguage: string;
            /** Documentation search (ioBrokerRAG, REST API v1) since 0.10.0: URL of the server, "" off; token optional. */
            docsUrl: string;
            docsToken: string;
            /** Single fields of 0.0.5 and earlier, moved into messengers at the first start. */
            telegramInstance: string;
            telegramUsers: string;
            telegramPrefix: string;
            confirmRequired: string;
            historyInstance: string;
            timeZone: string;
            /** Updates of adapters by the agent since 0.7.0 (tab "Write permissions"). */
            allowUpdates: boolean;
            securityEnabled: boolean;
            securityOsv: boolean;
            /** Daily security check since 0.15.0 (tab "Security"). */
            securityDaily: boolean;
            securityTime: string;
            securityNotifyAdmin: boolean;
            securityNotifyMessenger: boolean;
            securityChatLanguage: boolean;
            /** Ports, connections and CPU for the security check since 0.15.1 (tab "Security"). */
            securityBehaviour: boolean;
            /** Report about habits from ioBroker.recorder (tool habits_report, tab "General"). */
            habitsEnabled: boolean;
            habitsExclude: string;
            /** Suggestions from the habits, with buttons (lib/habit-suggestions.js). */
            habitsSuggest: boolean;
            habitsPerWeek: number;
            /** Confirmations by text in the conversations of sendTo callers since 0.7.2 (tab "Write permissions"). */
            textConfirmation: boolean;
            /** Temperatures, percentages and wind as whole numbers for callers that speak the answers (0.10.3). */
            roundSpokenValues: boolean;
            /** Scripts of the javascript adapter by the agent since 0.8.0 (tab "Write permissions"). */
            allowScripts: boolean;
            scriptInstance: string;
            allowForeignScripts: boolean;
            scriptVoice: boolean;
            /** Tab "Backup" since 0.4.0: automatic backup every so many hours (0 off, 24, 168) and how many to keep. */
            autoBackupInterval: number;
            backupKeep: number;
            /** Copy of every backup to an external server over SFTP. */
            remoteEnabled: boolean;
            remoteHost: string;
            remotePort: number;
            remoteUser: string;
            remotePassword: string;
            remoteDirectory: string;
            remoteHostKey: string;
            remoteKeep: number;
        }
    }
}

export {};
