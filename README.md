# GroupShield

A self-hosted WhatsApp bot that protects groups from people who try to crash them, flood them or take them over, and gives the owner a dashboard to control everything.

[![tests](https://github.com/rhizzyxvaici171-cloud/groupshield/actions/workflows/test.yml/badge.svg)](https://github.com/rhizzyxvaici171-cloud/groupshield/actions/workflows/test.yml)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/rhizzyxvaici171-cloud/groupshield)

## What it does

| Threat | Response |
|---|---|
| **Bug / crash messages** (invisible floods, zalgo, vCard bombs, oversized buttons, broken coordinates, deep nesting) | Deleted for everyone. Critical ones also remove and ban the sender. |
| **Spam** (floods, the same text again and again) | The whole burst is deleted and the sender warned. |
| **Links** (off, invite links only, or every link) | Deleted, warned, removed at the limit. |
| **Raids** (mass joins, several attackers at once) | Group locked to admins, then reopened automatically. |
| **Status tagging spam** | Deleted and warned. |
| **Banned people rejoining** | Removed again. |
| **Payloads hidden in a group's name or description** | Owner alerted. |
| **People trying to command the bot** | Only the owner is obeyed. Others are warned, and removed at the third try. |
| **Other bots in the group** | Their replies are deleted. Whoever called the bot is warned and removed at the third time. The bot account itself is removed. |
| **Scams** (fake jobs, investments, giveaways; off by default) | Suspicious messages are checked by the AI, and deleted only when it is sure. |
| **Banned words, muted members** | Deleted (and warned, for words). |
| **Numbers from other countries** | Removed on join, and their join requests refused. |

It also has an **AI teacher** that answers students' questions in your teaching style, from your own course notes, using free AI services.

On top of protection it does what group bots usually do: tag everyone (openly or hidden), polls, welcome and goodbye messages, open and close the group on a daily schedule, approve join requests, activity rankings, and full member and group management.

The bot never displays messages. It only inspects their structure, so a message that crashes a phone does not crash the bot.

## Put it online for free

You need a GitHub account and about ten minutes. Neon's free plan needs no card, and Render's free plan documentation does not ask for one.

1. **Database.** Sign up at [neon.com](https://neon.com), create a project, and copy its connection string. This keeps your WhatsApp login when the free host restarts. It is encrypted before it is stored.
2. **Bot.** Click **Deploy to Render** above, sign in with GitHub, and paste the connection string into `DATABASE_URL`. The password and encryption key are generated for you.
3. **Link WhatsApp.** In Render open *Environment* and copy `ADMIN_PASSWORD`. Open your `https://….onrender.com` address, sign in, wait about two minutes for the code, and scan it with **WhatsApp → Linked devices**.
4. **It keeps itself awake.** Free Render services sleep after 15 minutes without visitors, which drops WhatsApp and misses scheduled classes. The bot visits its own `/healthz` every 5 minutes (`KEEP_AWAKE=0` turns this off), but **a sleeping bot cannot wake itself**, so something outside must visit it too. Do not skip this: add a free HTTP monitor for `https://your-address/healthz` every 5 minutes at [uptimerobot.com](https://uptimerobot.com). *Settings* on the dashboard shows whether it arrives (**Woken from outside**). As a backup, the `uptime` workflow in this repository does the same less regularly once you set the repository variable `BOT_URL`.
5. **Protect a group.** Add the bot's number to your group and make it an **admin**. Without admin rights it can only alert you.

## Say it in your own words

You do not need to remember commands. As the owner, start a message with **Shield**, or use the box at the top of the dashboard:

- *Shield, close the group and teach them Nmap tomorrow at 5pm*
- *Shield, how is the class doing?*
- Reply to someone's message: *Shield, mute this one for an hour*

The AI only translates your words into the bot's own commands. Every one is checked: unknown commands are refused, a person must be tagged, replied to or given by number, and a group must be the one you are in or one you named. Removing people, changing admins and wiping things wait for your **yes**. Nobody but the owner is listened to.

## AI teacher (free)

Students ask with `.ask your question`, by tagging the bot, or by replying to one of its answers. It answers in your voice and level, uses your course notes before general knowledge, and follows the conversation. It also learns how you write from your own messages in the group.

Every answer starts with 🤖, and the AI never claims to be you, so students always know they are talking to your assistant.

**It thinks about who is asking.** It remembers each student's level, what they have (phone or laptop), what they struggle with and your last few messages together, and sends only the course notes that fit the question. When nobody tagged it, it decides whether a message is meant for the teacher at all. Students can see their record with `.progress` and erase it with `.forgetme`; contact details and secrets are never kept.

**Homework it marks:** `.homework tomorrow 18:00 Explain what an IP address is`. Students reply to that message, get a mark and feedback, and may try twice. `.hardtopics` shows what the group finds hard, and `.revise` teaches the hardest one again.

**Set it up (no card needed):**

1. Get a free key at [console.groq.com](https://console.groq.com) → *API Keys*. That gives roughly 1,000 questions a day.
2. Optional backup: a free key at [aistudio.google.com](https://aistudio.google.com) → *Get API key*. It is used automatically when Groq's free limit runs out.
3. Open your dashboard, go to **Teacher**, paste the key under **Main key** (and the Gemini key under **Backup key**), click **Save key**, then **Test**. It works at once, no redeploy. Keys are stored encrypted with `SESSION_SECRET` and never shown again in full. (You can also set `AI_API_KEY` in Render's *Environment* instead; a key saved on the dashboard takes priority.)
4. In the same section, write your name, how you teach, and paste your course notes.
5. In each class group, send `.ai on` and `.topic JSS2 Mathematics` (or use the dashboard).

### Live classes

- **You start one:** `.teach SQL injection`. The bot asks *"Who is online? React to this message"*. When enough people react (3 by default, `.classsize 4` to change), it teaches the topic in 3 to 5 short parts about a minute apart, posts a quiz poll, and reveals the answer a few minutes later. Students can ask questions during the class by tagging the bot or replying to any part. If not enough people react within 20 minutes, the class is postponed. `.start` begins at once, and `.endclass` stops it.
- **Students ask for one:** any day, a student tags the bot with *"teach us XSS"*, *"can you explain port scanning"* or *"give us a class on Linux"*, and the same who-is-online flow starts. There is one class at a time, and students can start up to 3 a day. Turn this off with `.studentclasses off`.
- **Daily class:** `.syllabus Networking basics; Linux; Nmap; Web basics` sets the order, and `.daily 18:00` starts a class on the next topic every day at that time (`.timezone Africa/Lagos` first). `.daily 18:00 until 2027-01-06` stops it after that day; on the dashboard it is *Last class on*.
- **One class at a set time:** `.schedule tomorrow 17:00 Nmap`. `.classes` lists what is waiting. `.post tomorrow 09:00 text` posts an ordinary message the same way.
- **From the dashboard:** open a group and its **Class** page. Type a topic and either click **Start now** or pick a date and time and click **Schedule**. Untick *Ask who is online first* to start without waiting for reactions. Running and upcoming classes are listed with **Start now**, **End** and **Cancel**.
- **Everything switches on by itself:** when a class starts (dashboard, `.teach`, daily or scheduled), the AI teacher and auto-answer are turned on for that group, so students can ask questions during the class. A scheduled class up to an hour late, for example after a restart, still starts. One missed by more than an hour is skipped, and you get a message.
- **Auto-answer:** `.autoanswer on` makes the bot answer any student message that looks like a question, with no tag needed. It skips replies to other people, messages that tag someone, and the teacher's own messages, and stays silent when a student hits a limit.

### Points, quizzes and attendance

- **Scored quizzes.** Quizzes (from `.quiz topic` and at the end of every class) list A, B, C, D options, and students reply with a letter. Each answer gets a quiet 📝 reaction so nobody can copy. When the quiz closes (4 minutes, or `.reveal`), the bot posts the answer and gives points: **+3** for correct, **+2** more for the fastest, **+1** for trying.
- **Attendance.** Everyone who reacted to the "who is online?" message gets **+1** when the class starts. `.attendance` lists who came to recent classes.
- **Leaderboard.** `.leaderboard` (everyone, once a minute) and `.points` (your own). `.resetpoints` starts over. The top three also show on the dashboard.

### More ways to learn

- **Questions about pictures.** A student sends a screenshot (an error, code, a diagram) and tags the bot in the caption, or replies to a picture and tags the bot. Needs the free Google Gemini key, because Groq's model reads text only.
- **`.summary`** gives latecomers a short catch-up of the recent discussion (everyone, once per 10 minutes).
- **Reminders.** "Class in 10 minutes" before every scheduled and daily class.
- **Your evening report.** At 21:00 (change it under **Control**, or leave it empty to turn it off) you get a private message with the day's classes and attendance, AI answers used, top students, what protection caught, and connection health.
- **Anonymous questions.** Shy students message the bot privately: `.anon how do hackers crack passwords?`. It is posted in their class group as *Anonymous question*, without a name, and the AI answers it there. The usual checks apply (no links, payloads or banned words), and it is limited to one every 5 minutes.
- **Student of the week.** Every Sunday at 18:00 the top scorer of the week is announced with the runners-up, then the weekly count starts again. All-time points stay. `.weekly off` turns it off.
- **`.savenote`.** Reply to any good explanation (yours or the AI's) with `.savenote` and it is added to your course notes.

### Inactive members

Switch it on per group with `.inactivity on` (or on the dashboard). Every morning at 09:00 the bot checks who has gone quiet:

1. **Silent for 3 days:** tagged with a friendly *"We haven't heard from you… Sit up!"*
2. **Still silent 3 days after that:** warned that they *will be removed today at 16:00* unless they send a message or react before then.
3. **Still silent at 16:00:** removed, and the group is told who was removed.

Any message or reaction, at any step, starts them over. Admins, owners, trusted members and the bot are never touched. New members get the full 3 days from the day they join, and the bot only counts days it has been watching the group. At most 20 people are removed a day, as a safety limit. The bot must be an admin to remove anyone; if it is not, it still reminds and warns, and tells you.

Change the steps with `.set inactivedays 3`, `.nudgetime 09:00` and `.removetime 16:00`. `.atrisk` shows who has been reminded or warned, and `.spare @person` cancels it for someone.

**Limits that keep it free:** one question every 15 seconds per student, 25 per student a day, 400 per group a day, and 800 in total a day (`AI_DAILY_LIMIT`). Free plans can change, so check the providers' pages.

**Privacy:** students' questions and your notes are sent to the AI provider to get an answer. Tell your students, and don't put private information in the notes.

## Staying connected

A WhatsApp bot can look connected while nothing gets through. GroupShield guards against that:

- **Watchdog:** every 2 minutes it pings WhatsApp's server. Two missed answers, or four failed sends in a row, and it reconnects by itself with the same login.
- **Group info is cached**, so sending many messages (a class) does not trip WhatsApp's rate limit.
- **Recent messages are kept**, so when a phone cannot decrypt one, WhatsApp can ask for it again and the student still sees it.
- **The keys that matter are saved within seconds**, so a restart never brings back stale ones. Everything else is saved every 15 minutes and before every stop, so a free database can rest in between: Neon's free plan has 100 compute hours a month, which a database that never rests uses up in under 17 days.
- **A database that does not answer is retried**, and the dashboard says so, instead of restarting for ever.
- **It says when it was away.** After more than 45 minutes offline it messages you with the times and the daily classes that did not happen. That time never counts against inactive members.
- **If another copy takes over the login** (for example briefly during a restart), it tries again after 2, 5, 10 and then 30 minutes, instead of stopping for good.
- **An AI request that stalls is cut off** after a time limit, so it can never block the questions behind it.
- **Only the groups it looks after are read.** A personal number can sit in a hundred groups or more. WhatsApp's library decrypts every message one at a time, and on a small free server the line grows faster than it moves, so your `.ping` waits behind thousands of strangers' messages while scheduled jobs still run. So the bot reads direct chats, groups where it is an admin, and groups you have set up (changed a setting or planned a class); everything else is dropped unread. The admin list is refreshed every 20 minutes. Turn on **Read every group** (`.allgroups on`) to read them all anyway.
- **It makes sure WhatsApp delivers to it.** A linked device only receives messages after telling WhatsApp it is active, and only while its pre-keys (what other phones need to start talking to it) are on WhatsApp's server. The library does both once at login and never retries; the bot checks both at every connection and every 30 minutes, says 'active' again, and uploads more pre-keys when they run low. The Connection panel shows both.
- **The who-is-who sync stays on.** Old chats are not downloaded, but the small sync that links phone numbers to WhatsApp's private ids is kept; turning it off makes sessions break.
- **Every notice from WhatsApp is answered.** The library has no handler for some notices (for example the one that comes with a contact's status update) and never answers them; WhatsApp then drops the connection (code 500). The bot answers those itself, and the Connection panel lists which ones it saw.
- **Silence is noticed.** If WhatsApp delivers nothing at all, from any chat, for 30 minutes, the bot reconnects; if that brings nothing either, it restarts itself (the host starts it again).
- **A stuck line is noticed.** If messages keep arriving from WhatsApp but none come out decrypted for 5 minutes, it reconnects by itself.
- **Busy groups do not slow it down:** activity counts are saved together every few seconds instead of on every message.

The dashboard's **Connection** panel shows all of this: last message received and sent, the incoming line (moving, or how many messages are waiting), how many messages from other groups were skipped, the last health check, unreadable messages, automatic reconnects and AI problems. It also warns if the login is saved only on the server's disk. **Reconnect** opens a fresh connection without unlinking.

## Unlinking WhatsApp

**Unlink WhatsApp** at the top of the dashboard (click it twice) signs the bot out: the device disappears from your phone's *Linked devices*, the saved login is deleted, and a new QR code appears so you can link the same or a different number.

## Run it on your own computer

Needs [Node.js](https://nodejs.org) 22 or newer.

```bash
git clone https://github.com/rhizzyxvaici171-cloud/groupshield.git
cd groupshield
npm ci
npm start
```

Open http://localhost:3000 and sign in with the password printed in the terminal.

## Switches

Every feature has an on/off switch, on the dashboard and as a command. Turning one off keeps its settings (times, syllabus, words) for when you turn it back on.

On the dashboard, each group card is organised into sections: **Protection**, **AI teacher**, **Classes**, **Inactive members** and **Group**. Each switch has its own settings right under it, greyed out while it is off.

| In a group (`.name on/off`) | What it switches |
|---|---|
| `shield` | all protection in the group |
| `antibug` `antispam` `antiraid` `antitag` `antibot` `antiword` `antifake` | each protection |
| `ai` `autoanswer` `pictures` `anonymous` `studentcommands` | the AI teacher, answering without a tag, picture questions, `.anon`, and students' `.leaderboard`/`.points`/`.summary` |
| `studentclasses` `reminders` `dailyclass` `weekly` | students asking for classes, 10-minute reminders, the daily class, student of the week |
| `inactivity` | reminding, warning and removing inactive members |
| `autoschedule` `welcome` `goodbye` | daily close/open, welcome and goodbye messages |

| Bot-wide (owner, `.name on/off`) | What it switches |
|---|---|
| `report` | your evening report |
| `learnstyle` | the AI learning your writing style |
| `testmode` | detect and log only; delete and remove nothing |
| `blockattackers` | also blocking critical attackers on the linked number |
| `allgroups` | reading every group, not only those where the bot is admin or that you set up (off by default; slow on a free server) |

`testmode` and `blockattackers` start from the `DRY_RUN` and `BLOCK_ATTACKERS` hosting settings. Once you flip them on the dashboard or by command, your choice wins and is remembered.

## Who controls it

By default **only the owner** is obeyed: the linked number, `OWNER_NUMBERS`, and co-owners added on the dashboard or with `.addowner`. Anyone else who uses a command gets a warning and is removed at the third (admins are warned but never removed). Everyone may use `.rules`.

`.access admins` lets group admins use the group commands too. Owner commands stay owner-only.

### How other bots are spotted

A bot's message looks like anyone's, so the evidence adds up:

- It quotes a command sent seconds earlier.
- It came within five seconds.
- It has a message id only bot libraries create.
- It looks like bot output (ad cards, buttons, channel forwards, long menus).
- It was caught before.

A reply is treated as a bot's when enough of these agree. The bot account is removed on its second catch, or at once when the evidence is overwhelming. People quoting each other in normal conversation are not affected. Owners and trusted people may use their own bots.

## Commands

Send `.menu` in a group for the full list. Reply to a person, tag them or add their number where one is needed.

| Area | Commands |
|---|---|
| General | `.menu` `.ping` `.uptime` `.rules` |
| Protection | `.status` `.shield` `.antibug` `.antispam` `.antiraid` `.antitag` `.antibot` `.antiword` `.antifake` (each `on`/`off`), `.antilink off/invites/all`, `.addword` `.delword` `.words`, `.allowcc 234,233`, `.set warnlimit 3`, `.scan` |
| Members | `.kick` `.ban` `.unban` `.warn` `.unwarn` `.warnings` `.mute 30` `.unmute` `.promote` `.demote` `.add` `.del`, inactive members: `.inactivity on/off` `.atrisk` `.spare` `.nudgetime` `.removetime` |
| Group | `.lock`/`.close` `.unlock`/`.open` `.autoclose 22:00` `.autoopen 06:00` `.tagall` `.hidetag` `.admins` `.groupinfo` `.link` `.resetlink` `.setname` `.setdesc` `.setrules` `.welcome` `.goodbye` `.requests` `.approve` `.reject` `.active` `.inactive` `.poll Q \| A \| B` |
| AI teacher | `.ask` (everyone) `.ai on/off` `.autoanswer on/off` `.topic` `.teach topic` `.start` `.endclass` `.classsize 3` `.daily 18:00` `.syllabus a; b; c` `.studentclasses on/off` `.lesson topic` `.quiz topic` `.reveal` `.summary` and `.anon` (everyone), and owner-only `.savenote` `.myname` `.persona` `.note` `.notes` `.clearnotes` `.forgetstyle` |
| Points | `.leaderboard` `.points` (everyone) `.attendance` `.resetpoints` `.weekly on/off` |
| Owner | `.access owner/admins` `.addowner` `.delowner` `.owners` `.trust` `.untrust` `.trusted` `.timezone Africa/Lagos` `.report` `.learnstyle` `.testmode` `.blockattackers` (each `on`/`off`) |

## Settings

All optional when running locally. See [.env.example](.env.example).

| Variable | Meaning |
|---|---|
| `ADMIN_PASSWORD` | Dashboard password. Required when hosted. |
| `SESSION_SECRET` | Encrypts the WhatsApp login. Required with a database. Keep it: without it you must link again. |
| `DATABASE_URL` | Postgres. Leave empty to store files in `data/`. |
| `OWNER_NUMBERS` | Numbers that get alerts and owner commands, e.g. `2348012345678`. The linked number is always an owner. |
| `DRY_RUN` | `1` = detect and log only. Good for a first day in a busy group. |
| `BLOCK_ATTACKERS` | `1` = also block critical attackers on the linked account. |
| `AI_API_KEY`, `AI_PROVIDER` | Free AI for the teacher: `groq` (default), `gemini` or `openrouter`. `AI_MODEL` / `AI_BASE_URL` for anything else that speaks the OpenAI chat format. |
| `AI_FALLBACK_API_KEY`, `AI_FALLBACK_PROVIDER` | A second provider, used when the first is out of free quota (default `gemini`). |
| `AI_DAILY_LIMIT` | Most AI answers per day, all groups together (default 800). |
| `PREFIX`, `BOT_NAME`, `THRESHOLDS` | Command prefix, name, detection limits as JSON. |

## Know the limits

- **It is heuristic.** A brand-new kind of bug may get through until a limit is added.
- **There is a short gap.** A message reaches members' phones before any bot can delete it.
- **It uses an unofficial WhatsApp connection** ([Baileys](https://github.com/WhiskeySockets/Baileys)). WhatsApp can restrict numbers that use one. Use a spare number, not your main one.
- **Anyone with the dashboard password, or both the database and the secret, controls the linked account.** Treat them like your phone.
- **A hard crash can lose up to 15 minutes of encryption state** when a database is used, so a few messages may not be readable afterwards. Normal restarts save first.
- **Bot spotting is evidence-based.** A bot that answers slowly, without quoting, in plain text, may get through.
- **The AI can be wrong.** It is a study helper, not an authority; your course notes make it much more accurate.
- **Free plans change.** Check the current terms of Render, Neon and UptimeRobot.

## How it is built

```
WhatsApp ── Baileys ── guard.js ──┬── detector.js   crash payload analysis
                                  ├── policy.js     links, floods, raids
                                  ├── commands.js   admin commands
                                  └── ActionQueue   one action at a time
web.js   password-protected dashboard
storage.js   encrypted files or Postgres
```

`npm test` runs 156 tests. `npm run demo` opens the dashboard with made-up groups (password `demo`), connected to nothing. All samples are synthetic: this repository contains no working crash payloads, and no feature that sends them.

## Credits

The dashboard is set in [Mona Sans](https://github.com/github/mona-sans) (SIL Open Font License).

The detection engine (`src/detector.js`, `src/thresholds.js`) is derived from [Sachi AntiCrasher](https://github.com/sachintha82288-cpu/sachi-anticrasher) by Sachintha Sampath, MIT License. GroupShield changes it as follows:

- Wrapped and edited messages are unwrapped, so a payload cannot hide inside them.
- Arabic, Thai, Yoruba, Hindi, Persian and emoji text is no longer mistaken for an attack.
- A message starting with the command prefix is still scanned.
- Deleting one message no longer clears the whole chat.
- With no owner set, strangers are no longer treated as the owner.
- Admin detection works in groups that use private `@lid` ids.
- Automated reporting to WhatsApp was left out because it can get the user's own account restricted.

The group controls, raid protection, dashboard, encrypted storage and hosting setup are new.

MIT License. See [LICENSE](LICENSE). Not affiliated with WhatsApp or Meta.
