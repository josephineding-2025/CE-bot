# How people use Tour Queue

There are three kinds of users. Facilitators don't use the app; reception calls batches on their behalf.

| Who | Uses | To |
|---|---|---|
| Visitor | Telegram bot | Join the queue, check their place, leave the queue |
| Reception | Dashboard (password protected) | Call batches, start and end tours, manage facilitators, broadcast, change settings |
| Visitors at the counter | Kiosk screen (secret URL, read only) | See the venue code, the numbers being called and the current wait |

## Visitor registration

```mermaid
flowchart TD
    A([Visitor arrives at the counter]) --> B[Scans QR code or opens the bot on Telegram]
    B --> C["Sends /register"]
    C --> D{Registration open?}
    D -- "No: closed or full" --> X[Bot explains why and stops]
    D -- Yes --> E[Types the 4-digit code shown on the kiosk]
    E --> F{Code valid?}
    F -- "No (5 wrong tries = 1 min lockout)" --> E
    F -- Yes --> G[Leader name]
    G --> H["Group size (1 to 10)"]
    H --> I["Phone number (optional, can skip)"]
    I --> J{Still room today?}
    J -- No --> Y[Sorry, just filled up]
    J -- Yes --> K(["Gets queue number #N and estimated tour time"])
```

## A group's journey through the queue

```mermaid
sequenceDiagram
    autonumber
    actor V as Visitor
    participant B as Telegram bot
    participant A as Tour Queue
    actor R as Reception
    participant K as Kiosk

    V->>B: /register + code + details
    B->>A: Register group
    A-->>B: #N, estimated time
    B-->>V: You are #N, around 16:20

    Note over A: Every few seconds, checks the forecast
    A-->>B: Reminder (once, about 10 min before)
    B-->>V: Your tour is coming up

    R->>A: Call next batch with a facilitator
    A-->>K: Now calling #N
    A-->>B: Called
    B-->>V: Come to the counter now

    alt Group shows up
        R->>A: Start tour
        R->>A: Back (tour finished)
    else Group does not show up
        R->>A: No-show
        A-->>B: Removed from queue
        B-->>V: We could not find you
        opt Group turns up later
            R->>A: Skip to front
            A-->>B: Back at the front
        end
    end
```

At any time a visitor can send `/status` to see their place and estimated time, or `/cancel` to leave the queue.

## What reception does

```mermaid
flowchart TD
    Q["Queue<br/>(auto-batched, first come first served)"] -->|Drag a group onto another batch| P[Pinned batch<br/>stays together, any size]
    P -->|Unpin| Q
    Q -->|"Call (next batch is preselected)"| C[Called<br/>facilitator busy]
    P -->|Call| C
    C -->|Mark a group no-show| N[No-shows list]
    N -->|Skip to front| Q
    C -->|Start tour| T[On tour]
    T -->|Back| F[Facilitator free]
    F --> Q
```

Reception can also:

- **Add a group at the counter** for visitors without Telegram. Any group size is allowed.
- **Add, rename and remove facilitators.** Click a name to rename it.
- **Broadcast** a message to every waiting and called group, for example during rain. Visitors see it marked `[Broadcasted message to all]`.
- **Open or close registration** by hand, open early, or reopen when space frees up after the day was full.
- **Change settings** live: tour length, changeover time, batch size, reminder lead time, and opening and closing times.
- **Read the log**, which records every action with a snapshot of capacity.

## Registration status

```mermaid
stateDiagram-v2
    [*] --> BeforeHours
    BeforeHours --> Open: Opening time, or reception taps "Open now"
    Open --> Full: Queue needs every tour left today
    Open --> Closed: Reception closes it (e.g. rain)
    Full --> Open: Reception reopens once space frees up
    Closed --> Open: Reception reopens
    Open --> AfterHours: Closing time
    Full --> AfterHours: Closing time
    Closed --> AfterHours: Closing time
    AfterHours --> [*]
```

The kiosk shows the venue code only while registration is **Open**. Otherwise it shows "Full" or "Closed".
