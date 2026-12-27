# Older Changelog

### 0.16.2 (2026-12-26)

- (sadam6752-tech) Security check: the cloud of Homematic IP (adapter hmip, port 8888) is no longer reported as a mining pool; other connections to such ports are one finding per process, network and port, so an accepted one stays accepted when the server changes
- (sadam6752-tech) Security check: `0.0.1-security`, the empty placeholder npm publishes in place of a removed malicious package, is a note instead of a critical finding

### 0.16.1 (2026-12-26)

- (GermanBluefox) New column "In jobs without confirmation" in the write permissions: background jobs may write these states without asking, also a job that reports only by voice. Off by default

### 0.16.0 (2026-12-23)

- (sadam6752-tech) New, off by default: "What are my habits?" in a messenger or the admin chat sends a report of what is switched by hand at about the same time on most days, and of the values of scripts you regularly correct, computed from ioBroker.recorder on your host, without the language model
- (sadam6752-tech) New, off by default: suggestions from the habits in the messenger, with a check against the past days, two buttons and a limit per week; nothing is switched or created
- (sadam6752-tech) Fixed: a request that arrived while the instance started was not continued when the instance was restarted again before the answer
- (sadam6752-tech) Fixed: "on", "1" or "yes" for a switch was written as `false`; an unclear value is now refused
- (sadam6752-tech) Fixed: a job with an interval started its interval anew at every restart before its first run
- (sadam6752-tech) Security check: a second change of the same package is reported again, also after the first one was accepted; a check without network or while npm installs something no longer forgets what was seen and accepted. Accepted "changed files" findings are shown once more after the update
- (sadam6752-tech) Security check: logins, HTTPS and the Node.js version are no longer checked here, the page "Health" of admin (8.4 or newer) does that; without that page the report names them as not checked
- (sadam6752-tech) An unexpected error in the background goes to the log instead of stopping the instance; an unreadable `telegram.chats` no longer prevents the start
- (sadam6752-tech) `house_events` names the script that switched something

### 0.15.6 (2026-12-22)

- (GermanBluefox) `sendTo` "ask" takes `once: true`: the conversation starts anew, without the earlier questions in the history

### 0.15.5 (2026-12-21)

- (sadam6752-tech) The pi libraries (chord, pi-ai, pi-codemode, pi-durable, pi-schema) are updated from 1.8.0 to 1.10.0. 0.15.4 and older cannot continue the conversations after that; at the first start the conversations are saved first (`pi-agent-preupgrade-….sqlite.gz`), to go back install 0.15.4 and restore this copy
- (sadam6752-tech) Code mode: the instructions no longer repeat the descriptions of all tools, which makes each request of a new conversation shorter; a script looks them up when it needs them

### 0.15.4 (2026-12-16)

- (sadam6752-tech) Security check: the findings of the last full check are shown on the page "Health" of admin (message `getHealth`, area "Security"), without the settings admin checks itself and without notes and accepted findings
- (sadam6752-tech) The pi libraries (chord, pi-ai, pi-codemode, pi-durable, pi-schema) are updated from 1.7.0 to 1.8.0. The store of the conversations gets schema 3, which 0.15.3 and older cannot use; at the first start the conversations are saved first (`pi-agent-preupgrade-….sqlite.gz`), to go back install 0.15.3 and restore this copy

### 0.15.3 (2026-12-14)

- (sadam6752-tech) Security check: the new setting "Security check on" (tab **Security**, on by default) switches it off completely: no security tools for the agent, no daily check, no watch of ports, connections and CPU
- (sadam6752-tech) The deletion of old conversations and of old pictures in the store also works with schema 3 of the store (Pi Durable 1.8)

### 0.15.2 (2026-12-09)

- (sadam6752-tech) Security check, stage 4: the tool `security_review` lets a model explain one package, file or script on request, in a separate call without tools, with the code as marked data; a file changed without a new version is compared with the same version on npm
- (sadam6752-tech) Security check: findings can be accepted (tool `security_accept`, confirmed in the chat), the messages can be in the language of each chat (setting "Messages in the language of the chat"), the answer names the time of the last check

### 0.15.1 (2026-12-09)

- (sadam6752-tech) Security check, stage 2: a hash of every code file of every installed package is kept, and a file changed without a new version of its package is reported (high); what is new since the last check is marked `new` (adapters and versions, packages with an install script, javascript scripts with risky calls). With the new setting "Check every day and report new findings" (tab **Security**, on by default, 06:30) pi-agent checks by itself every day and 10 minutes after an adapter was installed or updated, and reports new findings to the notifications of ioBroker (bell in admin) and to the messenger chats
- (sadam6752-tech) Security check, stage 3 (Linux): new open ports and processes, new networks of outgoing connections, connections to ports of mining pools, and a long high CPU load, from `/proc` every 5 minutes after a time of learning (new setting "Watch ports, connections and CPU", on by default); on Windows and macOS the long high CPU load of the instances from `system.adapter.<instance>.cpu`

### 0.15.0 (2026-12-09)

- (sadam6752-tech) Security check (tool `security_check`, stage 1): known malicious (`MAL-`, critical) and vulnerable (high, critical) versions of all installed packages from OSV.dev (only names and versions are sent; can be switched off in the new tab **Security**), adapters from outside npm or the ioBroker repository (notes), and risky settings (admin or web without login, no HTTPS on all interfaces, root, outdated Node.js or js-controller). Only the host of pi-agent; it only reads and warns
- (sadam6752-tech) A vulnerable package is one finding per version with all its advisories and the version that fixes them; adapters without an enabled instance are marked "(off)"; the time of the check is given in the time zone of the house. The agent does not promise that an update fixes a finding: only an adapter version that ships the fixed package helps

### 0.14.1 (2026-12-08)

- (sadam6752-tech) With a context limit (Tokens per request) a conversation is summarised after the answer, in the background, instead of before the request: a voice request that crossed the limit no longer waits 8-10 s for the summary. Before the answer only when the context would not fit the window of the model; a request during a running summary is answered with the old history. The debug log tells how long a summary took
- (sadam6752-tech) `remind_me` has an optional `notify` (`here`, `voice`, `messenger`, `admin`, the same words as `create_job`): a reminder asked on a voice satellite can be sent to the messenger chat ("send me in Telegram in one minute") instead of becoming a timer on the satellite, and one asked in a messenger chat can be spoken by the voice assistant. The target is kept with the reminder (survives restarts) and shown by `list_scheduled`; without a configured messenger the model gets a clear error

### 0.14.0 (2026-12-08)

- (sadam6752-tech) Commands of the shared command catalog of ioBroker (`standard: 'media.play'` in the help answer of an adapter) are shown to the model with their mark, `play [media.play]`, with the rule that the same mark means the same command on every adapter; `list_instances` names the marks of each instance and filters by mark or family (`standard`)

### 0.13.1 (2026-12-03)

- (sadam6752-tech) Telegram: a pressed inline button of another adapter or script (e.g. the poster buttons of movieswipe) is no longer answered as a chat message; the telegram adapter writes the button data to `communicate.request` like a message

### 0.13.0 (2026-12-02)

- (sadam6752-tech) The pi libraries (chord, pi-ai, pi-codemode, pi-durable, pi-schema) are updated from 1.5.2 to 1.7.0 together: newer models of the providers (e.g. GPT-6.2 Sol and Astra for OpenAI), more temporary provider errors are retried, and fixes of the providers
- (sadam6752-tech) **No way back without the backup:** Pi Durable 1.6.0 and later write the conversation store in a new format (tool calls v4, model requests v3) that pi-agent 0.12.x cannot use correctly: a tool call or model request that is still open is blocked there (`task_too_old`). At the first start of this version the conversations are therefore saved automatically before the store is converted, as `pi-agent.0.storage/backups/pi-agent-preupgrade-<time>.sqlite.gz` (never deleted automatically); without that copy the store is not opened. To go back to 0.12.x, install it and restore this backup in the tab **Backup**; conversations since the update are lost then

### 0.12.9 (2026-12-02)

- (GermanBluefox) A job that reports by voice no longer writes its report into the voice state itself: its task named the state ("say it on assistant.0.satellites.Salon.tts"), the write needed a confirmation that nobody can give to a job that only speaks, and every morning report began with "could not say it by voice" - while the answer itself was spoken there. The instructions of such a job say that its answer is spoken, and set_state on that state is refused with this hint instead of asking
- (sadam6752-tech) **Add installed instances** in the write permissions now adds every installed instance except admin, backitup and pi-agent, and also `0_userdata.0`; before, instances of the adapter types "general" and "storage" (web, discovery, influxdb, history, recorder ...) were left out too

### 0.12.8 (2026-11-25)

- (GermanBluefox) get_history asks the history instance that logs the state (its custom settings, e.g. influxdb.0) first, and house_snapshot names the asked states that a history adapter logs instead of the recorder: the gusts of a weather station logged by influxdb were answered as "not recorded"
- (sadam6752-tech) get_history leaves out a history instance that logs the state but is not running, so a stopped influxdb costs no wait for its answer

### 0.12.7 (2026-11-25)

- (sadam6752-tech) Code mode: `send_to` gives a script the answer of the adapter as a value, `{sent, instance, answer, note}`, instead of the text "Sent. Answer of …: {…}"; a script read `stations` of that text and found none. The chat keeps the text
- (sadam6752-tech) The pi libraries (chord, pi-ai, pi-codemode, pi-durable, pi-schema) are updated from 1.5.0 to 1.5.2 together

### 0.12.6 (2026-11-21)

- (sadam6752-tech) A request the model could not answer names the cause: "Request not answered (model_error: <error text of the model API>)" instead of only "model_error", in the chat, in the answer of sendTo and in the log

### 0.12.5 (2026-11-21)

- (sadam6752-tech) Voice messages in several languages: a chat chooses the language of its voice messages with a message `ru`, `de`, `en` (or `/ru`), kept until the next one and over restarts; without one the language of the settings applies, and with an empty field the language of the system (before, an empty field let the server decide). Canary needs the language told: a Russian voice message came back as "(nothing recognized)" while the system language is German

### 0.12.4 (2026-11-21)

- (sadam6752-tech) The instructions name the commands of each instance that describes itself (at most 12, e.g. `movieswipe.0 (suggest, search, …, openInLampa)`), so the agent finds the instance by what it can do: "open it in Lampa" led to nothing while only the name movieswipe.0 was listed

### 0.12.3 (2026-11-20)

- (sadam6752-tech) A conversation that used an adapter without a help, or heard from adapter_help that it has none, is now told when the adapter gains one (the same "UPDATED" line as after a changed help). Seen with movieswipe: a voice conversation had heard "takes no messages" from 1.1.6 and after the update to 1.2.0, which brought a movie search, kept answering that it has no access to the movie database.
- (@GermanBluefox) `send_to`: a data URL in an answer (e.g. the picture echarts rendered) reaches the model as its
  type and size instead of 4000 characters of base64

### 0.12.2 (2026-11-20)

- (@GermanBluefox) The helps of the adapters stay current: pi-agent reads them at its start and again after an
  instance restarts or its object changes; an instance without a help any more leaves the list. A conversation that
  used an instance whose help changed since is told to read it again, so it does not answer from what an older
  version could do (seen with a voice satellite: "the TV takes only exact links" after youtube-remote learned to search)
- (@GermanBluefox) The instructions name the instances that describe themselves; before telling the user that an
  adapter cannot do something, the agent reads its help in that request
- (sadam6752-tech) `@iobroker/testing` 6.3.2 (repository checker W0037); the changelog links to CHANGELOG_OLD.md

### 0.12.1 (2026-11-20)

- (@GermanBluefox) `adapter_help` for adapters that take no messages (web-only ones such as home3d): their help is
  the states they describe in their `io-package.json` (`instanceObjects` with `common.desc`), listed with type,
  whether they are writable and the description; `list_instances` marks them with `"help": true` too
- (sadam6752-tech) The help from states stays within 20000 characters like any other help; `list_updates` marks
  a new web-only adapter that describes its states with `"help": true` in `newAdapters`

### 0.12.0 (2026-11-20)

- (sadam6752-tech) A recorder installed, switched on, off or removed while the agent runs restarts the agent, so its
  tools come and go without a manual restart; `list_updates` names the adapters installed since the last look
  (`newAdapters`, with `"help": true` when the adapter describes its commands for `adapter_help`)
- (sadam6752-tech) A background job whose triggers are all times of day (a report every morning) runs up to 365 days
  or without an end instead of 30 days; the agent asks "one year or without an end?" when the user did not say how
  long, and the admin chat shows "no end"; every job conversation starts anew after 30 days, so a long report does
  not send months of history; with a recorder, job reports use `house_events`, `house_anomalies` and `usual_value`

### 0.11.1 (2026-11-19)

- (@GermanBluefox) Tool `adapter_help`: before the first `send_to` to an adapter the agent reads the description the
  adapter gives of its commands and states (message `help`, `common.supportedMessages.help`), without a write
  permission; `list_instances` marks those adapters with `"help": true`; the description of `send_to` points to it
  instead of telling the model to send `help` itself (that needed a write permission)

### 0.11.0 (2026-11-18)

- (sadam6752-tech) With ioBroker.recorder installed, four read-only tools: `house_events` (what was switched, when and by whom), `house_snapshot` (the house at a moment in the past), `house_anomalies` and `usual_value`; `get_history` reads from the recorder when the history instance has nothing for a state

### 0.10.5 (2026-11-15)

- (sadam6752-tech) New setting "Tokens per request (context)" (0 = as before): above it the older part of a
  conversation is summarised, so a long satellite conversation no longer sends up to 100k tokens with every request.
  The debug log shows the tokens of every model call (context, share from the cache, answer, cost)

### 0.10.4 (2026-11-13)

- (sadam6752-tech) Confirmation by voice: a bare yes or no keeps the language of the conversation. A spoken "Да" came
  back from speech recognition as "Yeah.", and the confirmation that followed was asked in German instead of Russian

### 0.10.3 (2026-11-13)

- (sadam6752-tech) New checkbox "Round values for spoken answers" (on by default): a caller that speaks the answers
  (ioBroker.assistant) reads temperatures, percentages and wind speeds as whole numbers, so the satellite no longer
  says "0,6 bis 8 Grad"

### 0.10.2 (2026-11-13)

- (sadam6752-tech) Confirmation by voice: the model no longer asks "Shall I?" itself before an action that the tool
  confirms, so the user answers once instead of twice
- (sadam6752-tech) A Russian request on a satellite that listens in German is confirmed in Russian (the letters of the
  question decide, not the context in front of it), and "Da" counts as yes
- (sadam6752-tech) A late reply of another adapter (its callback gone, because the adapter restarted while pi-agent
  answered it) is no longer taken for a request. ioBroker.assistant 1.9.0 and pi-agent answered each other in an
  endless loop after an update of the assistant

### 0.10.1 (2026-11-12)

- (sadam6752-tech) `ask` with `language` (ioBroker.assistant): the answer comes with the language it is written in
  (`result.language`), so a voice satellite can speak a Russian answer with a Russian voice instead of spelling it.
  The model marks the language (a reminder goes with each question); without a mark Cyrillic and Chinese letters
  still tell it. A different language than the caller listens in is logged

### 0.10.0 (2026-11-11)

- Documentation search: with the URL of an ioBrokerRAG server (tab "General") the agent searches the ioBroker
  documentation, the source code of the core and the READMEs of the adapters before it writes a script or explains an
  adapter (tool `search_docs`); only permissively licensed passages go to the model
- Daily token limit: cache reads no longer count (they were over 90 % of the tokens of a day); the count of the
  day starts anew once after the update
- Daily token limit: at 80 %, 90 % and 99 % the user gets a warning under the answer, once a day each; the log too
- Admin chat: a request refused by the daily limit (or failed otherwise) showed "thinking …" for ever; the chat now
  shows the error

### 0.9.7 (2026-11-11)

- send_to: the model asks an adapter for its commands with "help" first, when it does not know them —
  e.g. satellite-display 0.2.0, which adds, moves and removes tiles of the displays by chat

### 0.9.6 (2026-11-08)

- Photos sent to the bots of Telegram and MAX go to the model with their caption, the photos of an album as one
  question (at most 4); a text right after photos without caption is their question. Only the largest size of a
  Telegram photo is used; the model sees it once and keeps notes of it. New column "Photos" on the tab "Messengers"
  (off for rows saved before). Telegram saves photos only with "Save files"; "Delete received files after (days)" of
  telegram 6.3.0 removes old ones
- A picture whose answer has no picture notes is no longer taken for one that was never sent

### 0.9.5 (2026-11-05)

- Reminders asked on a voice satellite of ioBroker.assistant (1.4.9+) come back there: within 24 hours as a timer on
  the satellite (countdown, ring, the text spoken), else spoken on the satellite when due. Before, they went to
  `chat.answer` only. Scheduled writes, watches and background jobs of such a conversation are told on that satellite

Older changelog entries can be found in [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

### 0.9.4 (2026-11-04)

- Pictures go to the model only once: the model keeps notes of what a picture shows, later questions get the notes
  instead of the picture. The store keeps the newest 20 pictures, older ones are removed at the start

### 0.9.3 (2026-11-04)

- (@GermanBluefox) Pictures in `ask`: `images: [{ data: <base64>, mimeType }]` (JPEG, PNG, GIF, WebP, at most 4 of up
  to about 3.9 MB) go to the model with the text; a request may consist of pictures only. ioBroker.assistant passes
  on the photos of Telegram this way. The type is taken from the content; other files and larger pictures are dropped
  with a warning, so a picture the model refuses cannot block the conversation. A model without image input gets a
  note instead; `chat.pending` keeps only the text

### 0.9.2 (2026-11-04)

- Telegram: a warning in the log when the telegram instance also hands messages to an assistant instance (since
  telegram 6.1.0 also voice messages) or to text2command, because then every message gets two answers

### 0.9.1 (2026-11-03)

- Confirmation by voice: besides the plain yes word, "okay", "klar", "конечно" and the like count as yes, also with
  "bitte" or "please", and so do "Ya" and "Yup", which Whisper made of a short spoken "Ja". The model no longer tells
  a voice user to press a button

### 0.9.0 (2026-11-03)

- Voice messages: voice messages of Telegram and MAX (max 0.1.13 or newer) are turned into text by a local server with the transcription API of OpenAI
  (e.g. speaches with faster-whisper) or by OpenRouter, shown in the chat and answered like a written message. New
  block "Speech recognition" and column "Voice" on the tab "Messengers"

### 0.8.9 (2026-11-03)

- Updates: `list_updates` with `npm: true` compares every installed adapter with npm in one call, pi-agent included;
  `check_npm` and `update_adapter` also find an adapter by its title. The agent is told to call the tools again when
  asked to check, instead of answering from earlier results of the conversation

### 0.8.8 (2026-11-03)

- Limits: at most 10 requests per minute per conversation (setting) stop a loop of a script or another adapter
  before the model is asked; an optional limit of tokens per day stops all requests until midnight. New states
  `usage.tokensToday` and `usage.limitReached`
- OpenRouter: a model outside the catalog gets its prices, context window and answer length from the public model
  list of OpenRouter, so its cost is counted

### 0.8.7 (2026-11-03)

- Update of the agent runtime to pi-durable 1.5.0 (`@earendil-works/*` 1.5.0): the tool schemas are built with
  `@earendil-works/pi-schema` instead of TypeBox (the same JSON Schema), the admin chat history and the answers are
  read from the active context of the conversation

### 0.8.6 (2026-11-03)

- OpenRouter: a model that the catalog of the installed version does not list yet (e.g. `minimax/minimax-m3.1-flash`)
  works with conservative limits instead of failing with "Unknown model" / `no_model`
- After a change of the model, requests from sendTo callers (e.g. assistant) that a restart cut off use the new model
  instead of failing with `no_model`

### 0.8.5 (2026-11-02)

- Backups: the lists of backups show the time in the time zone of the house (e.g. `2026-11-02 18:31:40
  (Europe/Berlin) · by hand`) instead of UTC; a backup made at 18:31 read "17:31 UTC", and the wrong one was easily
  restored

### 0.8.4 (2026-11-02)

- Code mode (setting, off by default): for a question with several steps the agent writes a short script that calls
  its tools in a QuickJS sandbox; only the result goes to the model. Write permissions, simulation mode and
  confirmations hold for every call of the script, also in background jobs; a script survives a restart without
  running its finished calls again. The read tools give their values to scripts as objects. The instructions tell the
  model to write a script only when one call is not enough and to print only the result; it saves tokens only on
  questions with several steps, a simple question costs a little more

### 0.8.3 (2026-11-02)

- Background jobs: `create_job` sets up a task that runs up to 30 days ("while I am away, tell me when a window stays
  open while the heating runs", "every morning at 7 a report"). The adapter watches its triggers (a state condition,
  a time of day, an interval) and wakes the job's own conversation only when one fires; the job tells the user in the
  chat it was set up in, the admin chat, a messenger chat or by voice through ioBroker.assistant, or stays quiet.
  Actions of a job are always confirmed with ✅/❌. At most 5 jobs, paused after 20 wake-ups in one day; `list_jobs`,
  `stop_job`, `resume_job`, and a panel of the jobs in the chat of the admin
- The instance row in admin has a link that opens the chat (`common.localLinks`), at the address of the admin

### 0.8.2 (2026-11-02)

- Confirmation by text: the question is in the `language` the caller sends with `ask` (ioBroker.assistant: the
  language of its satellites) instead of the system language; a satellite listening in Russian could not hear the
  German "Ja" it was asked for. The same yes twice ("Да да.", what speech recognition made of one "Да") is yes; the log
  shows what was heard
- One language in the question about a script: the summary the model writes follows the language of the user (it was
  German in a Russian conversation), and the warnings ("file access", "setState with a computed id" …) are spoken in
  the language of the question; the messenger chat and the log keep them in English

### 0.8.1 (2026-11-02)

- Scripts: new scripts in TypeScript when the user asks for it; TypeScript is checked for syntax errors too

### 0.8.0 (2026-11-02)

- Scripts of the javascript adapter, off by default: the agent creates and changes scripts in the folder
  `script.js.pi-agent` (other scripts with an extra setting), starts, stops and reverts them; every step is confirmed
  on its own with the change line by line, by voice only with its own setting

### 0.7.3 (2026-11-01)

- Write permissions: buttons above the table switch the column "Write allowed", "Confirmation required" or
  "Restart allowed" for all rows at once

### 0.7.2 (2026-10-30)

- Confirmation by text in sendTo conversations (e.g. ioBroker.assistant), off by default: the question is the answer
  of the request, the next request decides; only "yes" confirms, anything else or 2 minutes of silence is no

### 0.7.1 (2026-10-30)

- Review: the migrations of old settings change the own instance object with a partial update (extendForeignObject)
- One objectChange handler for all watched objects, registered once

### 0.7.0 (2026-10-30)

- Adapter updates: tools `list_updates`, `check_npm` and `update_adapter` (repository or npm), only with "Allow
  adapter updates", for adapters with "Write allowed" and pi-agent itself, always confirmed in the chat
- `list_notifications` reads the notifications from the host, as admin shows them

### 0.6.4 (2026-10-29)

- Scheduler fullcalendar: repeating, longer and timed actions go to fullcalendar through `send_to`, but only for
  states pi-agent may write; asked where "Confirmation required" is set
- When fullcalendar is not installed or not allowed, the agent tells the user what is missing

### 0.6.3 (2026-10-29)

- Tool `notify_when`: a message in the chat when a state meets a condition, also for some minutes
- Tool `schedule_set_state`: a write later; the permission is checked again when it is due
- Tools `list_scheduled` and `cancel_scheduled` for reminders, scheduled writes and watches
- Tools `get_logs` and `list_notifications` (read only)

### 0.6.2 (2026-10-29)

- Tools `list_rooms`, `list_functions` and `find_states`: the states of a room and/or a function as set up in
  ioBroker ("the lights in the kitchen")
- `search_objects` and `get_state` also show min, max and the allowed values of a state

### 0.6.1 (2026-10-29)

- Tool `send_to`: commands to other adapters (e.g. a Telegram message), only to instances with "Write allowed",
  confirmed where "Confirmation required" is set
- The agent answers in the language of the question, unless the instructions (of the user or of the calling adapter)
  name a language

### 0.6.0 (2026-10-28)

- Tool `restart_instance`: restarts adapter instances with "Restart allowed" in the write permissions, after a
  confirmation in the chat; never pi-agent or admin
- Long-term memory: facts kept across all conversations (tools `remember` and `forget`, state `memory.list`, part
  of the backups); switch "Long-term memory" in the settings

### 0.5.2 (2026-10-28)

- Settings: the base URL and the notes on the system-wide AI settings are not wider on a large display than on a small one (repository checker E5509)

### 0.5.1 (2026-10-28)

- Timers of the adapter instead of the ones of Node.js (repository checker E5005)

### 0.5.0 (2026-10-28)

- The system-wide AI settings of admin (System settings, tab "AI") can be used: new key source; an instance without a key of its own takes them too
- Google Gemini and OpenRouter as providers (OpenRouter: one key for the models of many vendors, model IDs as `vendor/model`)
- sendTo `ask` accepts `conversation` and `instructions`: a conversation of its own per caller conversation, e.g. one per room of a voice assistant
- The three points above by GermanBluefox; an instance updated from 0.2.0 or older keeps its own key
- Admin chat: switch "Details" with the tool calls, their results and times, and the tokens of every request
- Admin chat: administrators can read the other conversations (messengers, other admin users, ioBroker.assistant)
- Admin chat: "New conversation" deletes the old conversation from the store at the next start (after a safety copy)

### 0.4.0 (2026-10-28)

- Tab "Backup": backups of the conversations by hand and automatic (daily or weekly) in the storage folder, which
  the ioBroker backup (BackItUp) contains; restore with a safety copy
- Copy of every backup to an external server over SFTP, and restore from it

### 0.3.0 (2026-10-28)

- OpenAI-compatible servers with an own base URL (Ollama, LM Studio, vLLM, Groq, OpenRouter, ...)
- The API key can come from the central credential store of admin 8; a changed credential restarts the instance
- Button "Test connection" in the settings
- Time zone: a list of all time zones with their UTC offset
- Requires admin 8.0.0 or newer

### 0.2.0 (2026-10-26)

- Chat in the admin: the menu entry "Pi Agent" opens a chat with the agent, one conversation per ioBroker user, with tool calls, confirmation buttons and reminders

### 0.1.0 (2026-10-26)

- Messengers: a table with one row per bot (active, instance, allowed users, prefix), for several Telegram instances and the MAX messenger (adapter `max`); the Telegram settings of 0.0.5 are moved into it at the first start
- Confirmations and reminders go back through the bot the request came from
- Allowed users can be separated by commas
- Write permissions: a table of scopes (instance, object ID or pattern with `*`) with the checkboxes "Write allowed" and "Confirmation required", and a button that adds the installed instances; the regular expressions stay under "Advanced"
- The settings have three tabs: General, Write permissions, Messengers
- "Dry run" is now called "Simulation mode (nothing is switched)"

### 0.0.5 (2026-10-26)

- Model field: a list of the models of the chosen provider, a model ID can still be typed in
- Fix: sendTo (e.g. `ask` from scripts, the model list) never reached the adapter, because `supportedMessages: {custom: false}` switched the message box off; the outdated key is removed from the instance at the first start, which restarts the instance once

### 0.0.4 (2026-10-26)

- Writes can require a confirmation with buttons in Telegram ("Confirmation required")
- New tool `remind_me`: reminders that survive restarts
- New tool `get_history`: past values from the history, sql or influxdb instance
- Token use and cost in `usage.*`
- Time zone setting: `remind_me` reads local times ("18:00", "27.10. 18:00"), answers and history are in local time, new tool `get_time`

### 0.0.3 (2026-10-26)

- Conversations are stored in SQLite instead of JSONL, which kept the whole history in memory
- Every conversation has its own queue: Telegram chats no longer wait for each other
- An answer that would give broken HTML is sent to Telegram as plain text; a quote in a link URL is escaped

### 0.0.2 (2026-10-25)

- Telegram answers keep their formatting: Markdown of the model is sent as Telegram HTML (bold, italic, code, links;
  tables as a monospace block), and Telegram chats are asked for short answers without tables
- Released through the CI workflow with npm provenance (trusted publishing)

### 0.0.1 (2026-10-25)

- Initial version: durable agent with the tools `search_objects`, `get_state`, `list_instances` and `set_state`
- Write allowlist and simulation mode; an interrupted write is never repeated; requests continue after a restart
- Telegram: talk to the agent through a telegram instance, with allowed users, prefix and one conversation per chat
- Providers: Anthropic, OpenAI, DeepSeek; every tool call is logged
