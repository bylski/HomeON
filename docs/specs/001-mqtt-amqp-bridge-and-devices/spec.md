# 001 · MQTT-AMQP bridge and devices service

Status: implemented · PR: #4 · 2027-01-01

## Problem

device-ingest currently both receives device traffic and owns the device registry, so every
future service (history, automations, accounts) would either subscribe to MQTT itself or depend
on device-ingest. Services talking over MQTT get no retries or dead letters when their database
or a handler fails: a failing callback is only logged ([c1]). This feature puts RabbitMQ between
the backend services, turns device-ingest into a thin bridge between the devices' MQTT and the
services' AMQP, and moves the registry into a new `devices` service. It serves functional
requirement 3 (collecting data from devices) and keeps the 5 s latency requirement ([c2]).

## Scope

In:

- **The architecture decided in D-0:** devices speak MQTT and backend services speak AMQP.
  `docs/architecture.md` is updated to say so.
- **RabbitMQ in the system-test stack** (`compose.system.yml`), next to Postgres and Mosquitto,
  which live there today ([c11]). Its config is kept in `config/rabbitmq/`, so the Pi deployment
  can reuse it.
- **For local development**, `docs/conventions/tooling.md` gets a `docker run` command. It starts
  RabbitMQ with its port published on `localhost` only and the credentials from
  `.env.shared.example`. The docs say nothing yet about running Postgres and Mosquitto locally,
  and this feature does not add that.
- **`compose.yml` changes:**
  - It gains a `devices` service that builds from its Dockerfile and publishes `3000:3000`.
  - `device-ingest` no longer publishes a port.
- **device-ingest as a stateless bridge.**
  - Upward, it validates MQTT discovery and telemetry and publishes them to RabbitMQ.
  - Downward, it validates command messages from RabbitMQ and publishes them to MQTT at QoS 1.
- **A new `devices` service.** It consumes discovery from RabbitMQ and upserts it into Postgres.
  It serves `GET /discovery/devices` on port 3000. That endpoint, its DTOs and its port move
  unchanged from device-ingest.
- **A small `libs/amqp` package** with the exchange names and the dead-letter queue that both
  services declare (D-4).
- **Supporting changes:** integration and system tests, compose files, env examples, and docs
  (listed in Defaults).

Out:

- A REST endpoint for sending commands and the service that produces command messages. This
  feature makes the bridge forward them, and a later feature adds the producer.
- Storing telemetry (a later history service). Telemetry is published, but nothing consumes it
  yet.
- Adding Mosquitto, Postgres or RabbitMQ to the shipped `compose.yml`. That open question in
  `docs/architecture.md` stays open ([c3]).
- TLS for AMQP (decided in D-3, together with MQTT and HTTP TLS later), and broker users per
  service (D-3).

## Decisions

### D-0 · Transport between services — **B2: a stateless MQTT-AMQP bridge** · decided by Patryk Przybylski

This was decided in the planning session before this spec, with the options weighed there.

| Option                                                                                   | For                                                                          | Against                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. MQTT only: every service subscribes to device topics                                  | One broker. This is today's rule ([c3]).                                     | No retries or dead letters between services ([c1]).                                                                                                                         |
| B1. device-ingest keeps the registry and also re-publishes everything to RabbitMQ        | AMQP between services.                                                       | A stateful service with business logic sits in the path of every message.                                                                                                   |
| B2. A stateless bridge between Mosquitto and RabbitMQ, plus a separate `devices` service | AMQP between services, and the code in the path is small and rarely changes. | Two brokers and one more service to run.                                                                                                                                    |
| C. RabbitMQ as the only broker, with its MQTT plugin                                     | One broker.                                                                  | Ties the device side to RabbitMQ\'s MQTT plugin and its limits (no QoS 2, retained messages only for MQTT subscribers, an assumption from planning). The user ruled it out. |
| D. Kafka with an MQTT bridge                                                             | Replay of old events.                                                        | Assumption: too heavy for a 1 GB Pi (Kafka runs on the JVM; not measured). The user ruled it out.                                                                           |

Why: AMQP suits the traffic between services (retries, dead letters), and MQTT stays at the
edge. Keeping the bridge free of state and business logic removes the risk of B1. The bridge is
the only backend MQTT client, which replaces the rule that several services listen to the same
topics ([c3]).

### D-1 · AMQP client library — **amqp-connection-manager on top of amqplib** · decided by Patryk Przybylski

| Option                                                                 | For                                                                                                                                                                                                                                                                                                                  | Against                                                                                                                                                                                                    |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. `amqp-connection-manager` on top of `amqplib` (suggested by Patryk) | The protocol layer is amqplib, the most used client. The wrapper reconnects and re-runs our setup functions on every reconnect, which is exactly where the D-4 queue declarations plug in. It emits `blocked` and `unblocked` (the D-7 trigger) and has a publish timeout (the D-7 confirm timeout). Types included. | Two packages. The wrapper has one npm maintainer. While disconnected it queues publishes in memory, with no documented limit, so the bridge must check the connection before publishing telemetry (D-7 A). |
| B. `rabbitmq-client`                                                   | Reconnects, re-subscribes and retries publishing by itself. TypeScript, no dependencies.                                                                                                                                                                                                                             | A single maintainer, with its own implementation of the protocol. Its API differs from most tutorials.                                                                                                     |
| C. `amqplib` alone                                                     | The long-standing standard client, with the most documentation. Ships TypeScript types.                                                                                                                                                                                                                              | Reconnection is a newer addition that we would wire up ourselves. The version on npm and the changelog disagree, which needs checking.                                                                     |
| D. `@cloudamqp/amqp-client`                                            | TypeScript, with automatic reconnection and consumer recovery.                                                                                                                                                                                                                                                       | A smaller community. The publish date and minimum Node version are unconfirmed.                                                                                                                            |

Evidence: amqp-connection-manager 5.0.1 was published 2026-10-17. It is MIT-licensed and ships its
types. It has a peer dependency on `amqplib` and one npm maintainer, and its repo was last pushed
2026-10-19 with 563 stars (npm registry and GitHub API, read 2026-11-05) [21]. Its README says it
will "Automatically reconnect when your amqplib broker dies in a fire". It also says "the setup
functions will be run every time amqp-connection-manager reconnects", and that it "queues messages
in memory until we reconnect" [22]. It documents a per-publish `timeout` and the `blocked` and
`unblocked` events [22]. rabbitmq-client has one npm maintainer, and its repo was last pushed
2026-10-16 with 176 stars (same method) [2].
rabbitmq-client: "Automatically re-connect, re-subscribe, or retry publishing" [1],
latest 5.1.0 published 2026-10-16 [2], and "To connect to RabbitMQ version 4.1.x or higher, you
must use version 5.0.3 or higher of this library." [1]. Its feature list does not mention
publisher confirms, but its quick-start code enables them with the comment "Enable publish
confirmations, similar to consumer acknowledgements" [1]. amqplib ships its types [3] and added
recovery as `connectWithRecoveryPromise` [4]. amqplib 0.10.6 changed to "a frame_max of 131072
by default for RabbitMQ 4.1.0 compatibility" [23], and its latest release is 2.2.1, published
2026-11-01 (npm registry, read 2026-11-05) [3]. The CloudAMQP client is a TypeScript client for
Node and browsers [5]. Assumption: D works with RabbitMQ 4.x; it was not checked.

Recommendation: A, because the protocol code is the most widely used, and the wrapper's hooks
(setup on reconnect, `blocked`/`unblocked`, publish timeout) map one-to-one onto D-4 and D-7.
amqplib is pinned to 2.2.x, which includes the RabbitMQ 4.1 fix [23], and the integration tests
run against the pinned RabbitMQ image. The recommendation still rests on the wrapper's own
reconnect working. Our tests check how we react to a reconnect (AC-7), not the library's
reconnect itself (see Known gaps).

Why: Patryk proposed amqp-connection-manager while deciding, and after the comparison he chose
it, which is the recommended option.

### D-2 · AMQP message contract — **Payload unchanged, address in routing key and headers** · decided by Patryk Przybylski

Only the discovery payload carries a `device_id`. Telemetry carries the component in `id`, and a
command carries `command`, but neither says which device it belongs to ([c4], [c5]).

| Option                                                                                                                   | For                                                                                                             | Against                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| A. Body is the unchanged schema payload. The routing key mirrors the topic. The topic's IDs also go into message headers | The body stays defined only by `config/schemas`. Consumers bind to keys with the same wildcards as MQTT topics. | A new contract for the key and headers. It is documented in a new `docs/conventions/amqp.md` but not generated from a schema. |
| B. Body is an envelope `{ device_id, component_id, command, payload }`                                                   | Everything is in one JSON object.                                                                               | A second message shape that needs its own schema, codegen and contract tests.                                                 |

Under A, the contract is:

- **Exchange:** one durable topic exchange, `home-on`.
- **Routing key:** the topic without its `home-on/` root, with `/` turned into `.`. For example,
  `home-on/v1/telemetry/esp1/dist` becomes `v1.telemetry.esp1.dist`.
- **Headers:** `device_id`, plus `component_id` and `command` where the topic has them. All of
  them are taken from the topic, never from the payload. On the way back, the routing key is
  authoritative. The bridge builds the MQTT topic from the routing key and dead-letters a command
  whose headers disagree with it.
- **Dead letters:** `home-on.dead-letter` is a fanout exchange bound to the `dead-letter` queue.
  That queue has no dead-letter exchange of its own, so nothing loops.
- **Queues:**

  | Queue                    | Bound to                           | Consumed by       |
  | ------------------------ | ---------------------------------- | ----------------- |
  | `devices.discovery`      | `v1.discovery.#`                   | devices           |
  | `device-ingest.commands` | `v1.commands.#`                    | the bridge        |
  | `dead-letter`            | the `home-on.dead-letter` exchange | (inspection only) |

- **Properties:** `content_type` `application/json`, `type` set to the topic's event segment
  (`discovery`, `telemetry` or `commands`), `timestamp`,
  and `message_id`, a fresh UUID per publish. The `message_id` is for following one message
  through the logs. It is not a dedupe key, because a replayed discovery gets a new ID.

Evidence: RabbitMQ's MQTT plugin maps topics to routing keys the same way (source is a fetched
paraphrase, so treat it as an assumption) [6]. In topic exchanges, consumers bind with `*` and
`#` [6]. RabbitMQ does not interpret these properties [7]. Nothing enforces that IDs are free of
dots: the discovery schema has no pattern on `device_id` ([c17]). So the bridge rejects a topic
whose segment contains a dot (AC-1).

Recommendation: A, because it keeps `config/schemas` the only definition of a payload.

Why: accepted the recommendation after the walkthrough of both message shapes.

### D-3 · Trust boundary and broker access — **The bridge validates, one shared broker user** · decided by Patryk Przybylski

Devices are the untrusted side. Today device-ingest drops anything that does not parse or fails
the schema ([c6]). Anyone who can publish to `v1.commands.#` can make the bridge send a command
to a device.

| Option                                                                                                                                                                                                                                                    | For                                                                                                                                                                 | Against                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. The bridge validates in both directions: device events and commands. Services trust the broker. One broker user, shared by the services. The AMQP port is not published on the host in the system stack, and only on `localhost` for local development | Validation happens once, at the edge. The zod schemas stay in the bridge. The broker can only be reached from inside the compose network, or from your own machine. | Any service holding the shared password can publish a command.                                                                                                                  |
| B. As A, but each service gets its own broker user with only the permissions it needs                                                                                                                                                                     | Only the intended producer can publish commands.                                                                                                                    | Users have to be created at broker start, by a script or by a definitions file with the password hashes in the repo. Per-service users matter more once a real producer exists. |
| C. The bridge and every consumer validate, with one shared user                                                                                                                                                                                           | Defence in depth.                                                                                                                                                   | The zod schemas move to a shared `libs/` package ([c7]). Each payload is validated twice on the Pi.                                                                             |

Under A, the RabbitMQ container creates the user from `RABBITMQ_DEFAULT_USER` and
`RABBITMQ_DEFAULT_PASS`. The test credentials sit in `compose.system.yml`, like the Postgres ones
there today ([c11]). The services read them from `ENV_AMQP_URL`, for example
`amqp://user:pass@rabbitmq:5672`. The `.env.shared.example` file holds placeholder values.

Evidence: RabbitMQ permissions "are expressed as a triple of regular expressions" for configure,
write and read, applied per vhost [15]. "Exported user data contains password hashes as well as
password hashing function information." [16] The default `guest` user "can only connect over a
loopback interface (`localhost`)" [15], so the services need a user of their own.

Recommendation: A, because the only command producer does not exist yet. B is cheap to add with
that feature, and A already keeps the broker off the network.

Why: accepted the recommendation.

**Addendum: TLS for AMQP.** `docs/goals.md` requires that "data must be encrypted" ([c21]). TLS
for AMQP is left for a later security feature, which also covers MQTT and HTTP, so the
certificates are set up once. Until then the mitigation is that the AMQP port is reachable only
inside the compose network, or on `localhost` in development, so the traffic never leaves the
machine. Decided by Patryk Przybylski, accepting the recommendation over doing AMQP TLS now
(certificates, plus CPU on the Pi, for traffic that stays on the machine while MQTT is still
unencrypted).

### D-4 · Who creates the exchange and queues — **Each service declares its own queue** · decided by Patryk Przybylski

| Option                                                                                                                         | For                                                                                                                                                         | Against                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. One shared topology module in `libs/`. Every service declares the whole topology when it connects (declaring is idempotent) | Whichever service connects first creates every queue, so a discovery published before `devices` has ever run is kept. The topology is in one reviewed file. | Each service needs permission to declare all queues. Adding a consumer means changing the shared module.                                                                                                            |
| B. A definitions file that RabbitMQ loads at startup                                                                           | Queues exist before any service connects.                                                                                                                   | A node that imports definitions does not create its default user. The users and their password hashes would have to be in the file.                                                                                 |
| C. Each service declares only the exchanges it uses and its own queue and bindings                                             | Self-contained services.                                                                                                                                    | Only on a fresh RabbitMQ (first install, wiped volume): a message published before its consumer has ever declared its queue routes nowhere and is dropped. Once a queue exists it is durable, and C behaves like A. |

Under A and C, the TTL, the dead-letter exchange and the dead-letter cap are **queue arguments**
set in code, not policies. Policies can be changed later, but they have to be applied on the
broker side (with `rabbitmqctl` or a definitions file), which is the setup step A and C avoid.
The cost is that changing an argument later means deleting and re-declaring that queue.

Evidence: "For unroutable messages, the broker will issue a confirm once the exchange verifies a
message won't route to any queue" [8]. Unroutable messages are dropped unless published with
`mandatory`, and "The publisher must have a returned message handler set up in order to handle
the return" [7]. "If a blank (uninitialised) node imports a definition file, it will not create
the default virtual host and user." [16] Retained discovery reaches the bridge only when it
(re)subscribes ([c5]). Some queue arguments "remain immutable over the entire lifetime of the
queue", and redeclaring with different ones raises `PRECONDITION_FAILED` [19].

Recommendation: A, because it closes the silent-loss case at startup without putting secrets in
the repo.

Why: Patryk wants self-contained services, where each service owns its own queue and the bridge
does not know which consumers exist. The walkthrough showed the loss is limited to a fresh
RabbitMQ and recovers, so a shared module is not worth it. Under C:

- **The bridge** declares the `home-on` and `home-on.dead-letter` exchanges, the `dead-letter`
  queue and its own `device-ingest.commands` queue.
- **`devices`** declares both exchanges, the `dead-letter` queue and its own `devices.discovery`
  queue and binding. It declares them before it reports healthy.
- **Shared names.** The exchange names, the `dead-letter` queue and its arguments are used by both
  services, so they live in a small `libs/amqp` package ([c7]). Each consumer's own queue stays in
  its service.
- **On a fresh RabbitMQ**, a discovery the bridge publishes before `devices` first starts has no
  queue. The bridge publishes discovery with `mandatory`, so RabbitMQ hands it back. That marks a
  replay as pending, and D-7's retry timer replays it once `devices` has declared its queue. See
  Known gaps.

### D-5 · Durability per event type — **Discovery and commands persistent, telemetry transient** · decided by Patryk Przybylski

Durable queue: the queue survives a RabbitMQ restart. Persistent message: the broker writes it to
disk before confirming it. That is safer, but costs a disk write per message on the SD card.

| Option                                                                                                                            | For                                                                                                                                  | Against                                                       |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| A. Discovery and commands are persistent. Telemetry is transient, published without `mandatory` and without waiting for a confirm | Discovery and commands are rare and must not be lost. Telemetry is frequent, already QoS 0 from the device, and has no consumer yet. | Telemetry queued during a RabbitMQ restart is lost.           |
| B. Everything persistent                                                                                                          | Nothing is lost once it reaches RabbitMQ.                                                                                            | One SD-card write per reading.                                |
| C. Everything transient                                                                                                           | The lightest option.                                                                                                                 | A RabbitMQ restart loses unconsumed discoveries and commands. |

Under A:

- **Discovery.** The bridge waits for the confirm on each discovery publish. A confirm that fails
  or times out is what tells the bridge a discovery did not make it, which D-7 then recovers
  from.
- **Commands.** This feature has no command producer, so for commands A is a contract rule in
  `docs/conventions/amqp.md`: a producer publishes commands persistent and waits for the confirm.
  The bridge's part is the durable command queue.

Evidence: "basic.ack for a persistent message routed to a durable queue will be sent after
persisting the message to disk." [8] Telemetry is QoS 0 because "a new reading follows shortly"
([c5]). Assumption: SD-card wear is significant at telemetry rates. It was not measured.

Recommendation: A, because it matches the guarantees MQTT already gives each event type.

Why: accepted the recommendation.

### D-6 · How long a command may wait — **30 s, then dead-lettered** · decided by Patryk Przybylski

A durable command waits in its queue while the bridge is down, and would reach the device
whenever the bridge comes back, possibly hours later. Under D-4 the expiry is a queue argument,
and changing it later means deleting and re-declaring the queue [19]. So it is decided now,
before a producer exists.

| Option                                                                                                 | For                                                                                                                                                                                                                                           | Against                                                                   |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| A. Commands expire after 30 s in the queue (a queue TTL), and expired ones go to the dead-letter queue | A stale "set ON" waiting in RabbitMQ never reaches a device late. At most one command already handed to MQTT when the connection drops can still arrive after the reconnect (see the bridge consumer default). Expired commands stay visible. | A command sent during a bridge restart longer than 30 s is not delivered. |
| B. No expiry                                                                                           | Every command is delivered eventually.                                                                                                                                                                                                        | A late command can switch something at an unexpected time.                |

Evidence: RabbitMQ supports a per-queue message TTL. Expired messages are dead-lettered when the
queue has a dead-letter exchange [9]. Per-message TTLs only expire at the head of the queue [17],
so a per-queue TTL is the predictable choice.

Recommendation: A, because a late command is worse than a lost one for a home device.

Why: accepted the recommendation.

### D-7 · Bridge behaviour while RabbitMQ is unavailable — **Drop telemetry, replay retained discovery** · decided by Patryk Przybylski

mqtt.js keeps delivering QoS 0 messages while the AMQP connection is down. Retained discovery
reaches the bridge again only when it re-subscribes to MQTT ([c5]).

| Option                                                                                                                                                                 | For                                                                                                                                  | Against                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| A. Drop telemetry. When a discovery publish fails, re-subscribe to MQTT discovery once RabbitMQ accepts publishes again, so Mosquitto replays every retained discovery | No memory grows while RabbitMQ is down. The registry catches up from the retained source of truth. A replay rewrites no row (AC-13). | Discovery reaches `devices` only after RabbitMQ is back, which is the earliest anyway.        |
| B. Keep unpublished messages in a bounded in-memory buffer and send them when the connection is back                                                                   | Telemetry from a short outage survives.                                                                                              | Memory use on the Pi grows with the outage, and old messages are dropped once the cap is hit. |
| C. Drop everything and log it                                                                                                                                          | The simplest option.                                                                                                                 | A discovery sent during the outage stays missing until the bridge restarts.                   |

Under A, the bridge does this:

- **Telemetry.** It checks the connection state before each publish and drops the reading when
  RabbitMQ is not ready. amqp-connection-manager (D-1) would otherwise queue it in memory until
  the reconnect.
- **Discovery.** It is published with `mandatory` and a 5 s publish timeout. Any of these marks a
  replay as pending:
  - a rejection, a nack or a timeout,
  - a returned message (no queue is bound yet),
  - the limit of 100 unconfirmed publishes.

  A discovery that was queued while disconnected may still arrive late, and that duplicate is
  harmless (AC-13).

- **When the replay runs.** While a replay is pending, it runs on the first of three events:
  - the AMQP connection comes back,
  - RabbitMQ lifts a block on publishing (a memory or disk alarm blocks the connection without
    closing it),
  - a retry timer fires: after 5 s, doubling up to 5 minutes, while the connection is up.

  The timer covers a timeout or a returned message on a healthy connection, where neither of the
  other two events ever fires.

Evidence: mqtt.js re-subscribes on reconnect by default, and topics are "automatically subscribed
again" [10]. A retained message "MUST be sent to the subscriber" on a new subscription [11]. A
memory alarm in RabbitMQ blocks publishers [13].

Recommendation: A, because retained discovery already is the source of truth, and replaying it
costs nothing.

Why: accepted the recommendation.

### D-8 · What `devices` does when handling a message fails — **Retry temporary failures, dead-letter the rest** · decided by Patryk Przybylski

Dead-letter queue: a side queue where messages that failed for good are kept, so you can inspect
them instead of losing them.

| Option                                                                                                                                                                                                                                                   | For                                                                                                               | Against                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| A. Handle one message at a time and ack after the database commit. Retry a temporary failure (see below) after 1 s, 2 s, 4 s and so on up to 30 s, keeping the message. Any other failure goes straight to the dead-letter queue, and its body is logged | Nothing is lost while Postgres restarts, and the order of messages is kept. A bad message cannot block the queue. | While Postgres is down, the queue waits behind the first message. That is fine, because no other message could succeed either. |
| B. Log and drop on any failure, as device-ingest does today                                                                                                                                                                                              | The simplest option.                                                                                              | A Postgres restart silently loses every discovery that arrives meanwhile.                                                      |
| C. Always requeue                                                                                                                                                                                                                                        | Simple, and never loses a message.                                                                                | One poison message is redelivered forever and blocks the queue.                                                                |

Under A, a failure is **temporary** when it is one of these:

- A Postgres error in SQLSTATE class `08` (connection exception).
- `57P01`, `57P02` or `57P03`, which Postgres sends while shutting down or starting up.
- A class `53` error (insufficient resources, such as too many connections).
- A Node socket error: `ECONNREFUSED`, `ECONNRESET` or `ETIMEDOUT`.
- A connection-pool timeout.

Every other failure is permanent: a body that is not JSON, or a row the database rejects. The
addenda below extend the temporary set and add a check at startup.

Evidence: a missing dead-letter exchange means "the messages are silently dropped" [9]. A
consumer that requeues a malformed message loops on it, because classic queues have no delivery
limit; only quorum queues default to 20 [12]. Today callback errors are only logged ([c1]).
Holding one message unacked through a long outage is safe with classic queues: RabbitMQ's
delivery acknowledgement timeout ("The default timeout is 30 minutes") applies only to quorum
queues as of RabbitMQ 4.3 [20]. That last part is a fetched summary, so treat it as an
assumption. If it is wrong, after 30 minutes RabbitMQ cancels the consumer and redelivers the
message, and the idempotent upsert absorbs the repeat.

Recommendation: A, because recovering from failures is why we chose AMQP over MQTT between
services.

Why: accepted the recommendation.

**Addendum (review round 2): errors from a missing Postgres container.** The temporary set also
includes `ENOTFOUND` and `EAI_AGAIN` (Docker DNS cannot resolve the database host while its
container is stopped or recreated) and node-postgres's "Connection terminated unexpectedly" (the
server died mid-query, with no code). Without them, a Postgres restart would dead-letter the
discovery in hand. A wrong database host in config then retries forever, logging the error on
every attempt. Decided by Patryk Przybylski, accepting the recommendation.

**Addendum (review of the finished branch): a connection that dies during an upsert.** The temporary
set also includes `EPIPE` and node-postgres's "Client has encountered a connection error and is not
queryable". The second one often arrives through the rollback: it runs on the dead connection too,
and its error replaces the one that ended the transaction. Every connection also has an error
listener while a query holds it, because without one the lost connection ended the process before
any retry ran. The errors without a code are recognised by their whole message, because Drizzle's
errors quote the payload, and a device name that contains such a text must not turn a permanent
failure into an endless retry. Both services restart after a crash (`restart: unless-stopped` in `compose.yml`).
Decided by Patryk Przybylski, who approved fixing all findings of that review.

**Addendum (review of the finished branch): a database that is not set up yet.** Under A as first
written, a missing table is a permanent failure, so starting `devices` before its migration
dead-lettered every discovery. This changes A:

- **At startup** `devices` checks that the database is reachable and has every table and column the
  code uses. Until it has, the service logs the reason and checks again after 1 s, 2 s, 4 s and so on
  up to 30 s. A server that takes the connection but does not answer within 10 s counts as not
  reachable. That limit applies to the check only, since on the shared pool it would also fail
  requests that wait for a free connection under load. The service connects to RabbitMQ and opens
  its HTTP port only once the check passes, so discoveries wait in their queue. On a first install
  the queue does not exist yet either, and the gap "Fresh RabbitMQ" applies until the service has
  started.
- **While running**, a missing table (`42P01`) or column (`42703`), a missing database (`3D000`), a
  read-only database (`25006`) and a refused login (`28P01`, `28000`) count as temporary. None of
  them depends on the message, and no other message could be stored either.

The cost is that a wrong password or a forgotten migration shows up as a service that keeps waiting
and logging, not as one that exits. Decided by Patryk Przybylski after the review.

### D-9 · Database for `devices` — **A new `devices` database** · decided by Patryk Przybylski

| Option                                                              | For                                                                                                                            | Against                                                                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| A. A new database `devices`, starting from the existing migration   | Each service owns a database named after it. Nothing real is lost: retained discovery refills the registry on the first start. | Rows in an existing local `device-ingest` database are not carried over, and you create a `devices` database by hand for local development. |
| B. Keep the database named `device-ingest` and let `devices` use it | No data moves, and nothing changes locally.                                                                                    | The registry lives in a database named after a service that no longer owns it.                                                              |

Evidence: the database name is hard-coded in the db client, the drizzle config and
`compose.system.yml` ([c9], [c10], [c11]).

Recommendation: A, because the bridge no longer has a database and the name should match the
owner.

Why: accepted the recommendation.

### D-10 · RabbitMQ image and limits — **Plain image with explicit limits** · decided by Patryk Przybylski

These settings live in `config/rabbitmq/`. The system-test stack uses them now, and the Pi
deployment will reuse them once the open `compose.yml` question is settled.

| Option                                                                                                                                                                | For                                                        | Against                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A. The plain `rabbitmq` image on a pinned 4.x tag, with an absolute memory watermark of 256 MiB, a container memory limit of 384 MiB, and a free-disk limit of 500 MB | Lighter. Its memory use is predictable on a 1 GB Pi.       | No web UI. Dead letters are seen in the logs (the bridge and `devices` log each body they dead-letter, but not an expired command, which RabbitMQ dead-letters itself) and counted with `rabbitmqctl list_queues`. |
| B. The management image                                                                                                                                               | A web UI that shows queues and lets you read dead letters. | The management plugin costs extra RAM (not measured).                                                                                                                                                              |

Evidence: the official image is built for arm32v7 and arm64v8 [14]. By default a node uses about
60% of the available RAM, and a resource alarm then blocks publishers [13]. "By default 50MB is
required to be free on the database partition" [18]. Assumption: the 256 MiB, 384 MiB and 500 MB
figures are starting points. Nothing measured them, and the Pi's total is also unmeasured: Postgres
plus Mosquitto plus RabbitMQ plus two Node services. They should be measured on the Pi with
`docker stats` once the stack runs there.

Recommendation: A, because RAM is the scarcest resource on the Pi. The management image can still
be used locally during development.

Why: accepted the recommendation.

### D-11 · How many dead letters are kept — **The newest 1000** · decided by Patryk Przybylski

| Option                                                                           | For                                                                                                      | Against                                                                                                                                                            |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A. The newest 1000. When the queue is full, the oldest dead letter is dropped    | Bounded RAM and SD-card use. The most recent failures, the ones you are likely to investigate, are kept. | Old dead letters disappear once 1000 newer ones exist. The bodies a service dead-lettered are still in the logs; an expired command (D-6) is gone without a trace. |
| B. The first 1000. When the queue is full, new dead letters are refused and lost | Keeps the first failures of an incident, which often show its cause.                                     | A fresh failure is lost while the queue is full.                                                                                                                   |
| C. No limit                                                                      | Nothing is lost.                                                                                         | A repeated failure can fill RAM and the SD card until RabbitMQ's alarms block every publisher.                                                                     |

Evidence: a length limit is one of the reasons RabbitMQ drops or dead-letters messages [9]. A
memory alarm blocks publishers [13].

Recommendation: A, because an unbounded queue can take the whole broker down, and the logs keep
every body that a service dead-lettered.

Why: accepted the recommendation.

**Correction (review of the finished branch): expired commands are not logged.** D-10 and D-11 first
said that the logs keep every dead letter. RabbitMQ moves an expired command to the dead-letter
queue by itself, so no service sees it and its body is only in that queue, until 1000 newer dead
letters push it out.

### D-12 · A channel that dies while the connection stays up — **Reconnect after 5 s only when our own setup fails** · decided by Patryk Przybylski

Found after review. When RabbitMQ closes only a channel, amqp-connection-manager 5.0.1 does not open
a new channel by itself ("Wait for another reconnect to create a new channel.", [34]). In practice
the reconnect comes anyway: amqplib emits `'error'` on the raw channel when the server closes it
([36]), nothing listens for it, so the error is rethrown ([37]) and the connection drops; the
manager then reconnects. A real-broker run confirmed it: after a forced channel error both
services recovered by themselves in about 5 s. What is not covered is a setup that throws in our
own code while the channel stays open, which leaves the consumer running on a half-set-up
channel.

| Option                                                                                                                                                          | For                                                                                                            | Against                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| A. Only when our own setup throws, call `connection.reconnect()` after 5 s, and pin the library's recovery from server-closed channels with an integration test | A few lines per service; the test fails if a future `'error'` listener on the raw channel stops the escalation | Recovery from server-closed channels still rests on amqplib's behaviour, guarded only by that test |
| B. Watch channel closes ourselves too and reconnect after 5 s                                                                                                   | Recovery no longer depends on the unhandled-error escalation                                                   | More code that mostly duplicates what already happens                                              |
| C. Rely on the library alone                                                                                                                                    | No new code                                                                                                    | A setup failing in our own code leaves the service half set up until restarted                     |

The first version of this decision (full close-watching, decided before the library's escalation
was known) was revised with the user once the real-broker run showed it.

Recommendation: A, because it covers the one gap without re-implementing what the library chain
already does.

Why: accepted the recommendation after the revised evidence.

## Provided by dependencies

Added in the design round after the spec was locked: the dependency inventory step did not exist
when this spec was written. Versions are the ones the lockfile pins.

| Behaviour the spec needs                                                                                                           | Provided by                                                                                                                                              | Differs from what we need                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Declare exchanges, queues and prefetch on every (re)connect (D-4, AC-2)                                                            | amqp-connection-manager 5.0.1 `createChannel({ setup })` runs every setup on each new channel ([26])                                                     | A failing setup is only emitted as `'error'` on the wrapper ([26]), which crashes Node when nothing listens                                                                                                                            |
| Restart the command consumer after a reconnect or a server cancel, and stop it while MQTT is down (bridge consumer default, AC-11) | `ChannelWrapper.consume` keeps the consumer and re-consumes it after the setups ([26]); `ChannelWrapper.cancel` removes it so it is not restarted ([27]) | The wrapper's `prefetch` option is per consumer, so `prefetch(1, true)` stays in `setup`                                                                                                                                               |
| At most one command in flight across a consumer restart (AC-11)                                                                    | amqplib 2.2.1 `channel.prefetch(1, true)` (global)                                                                                                       | Global prefetch is "deprecated and disabled by default starting with RabbitMQ 4.3" ([28]); see Known gaps                                                                                                                              |
| Settle a message on the channel it arrived on (D-8, AC-9)                                                                          | amqplib `ack`/`nack` on the raw channel                                                                                                                  | The wrapper's `ack` goes to whatever channel is current ([29]), and "deliveries must be acknowledged on the same channel they were received on" ([30])                                                                                 |
| Publish with confirm, `mandatory` and a timeout (D-5, D-7)                                                                         | `ChannelWrapper.publish(..., { persistent, mandatory, timeout })`                                                                                        | Returned messages are not exposed by the wrapper; the `'return'` listener stays on the raw channel in `setup`. Without a channel the wrapper queues publishes in memory with no limit ([22]), so telemetry checks the connection first |
| Know when RabbitMQ blocks publishers (D-7)                                                                                         | `AmqpConnectionManager` `'blocked'`/`'unblocked'` events ([22])                                                                                          | No `isBlocked()`; the bridge keeps its own flag                                                                                                                                                                                        |
| Replay retained discovery (D-7, AC-7)                                                                                              | mqtt 5.16.0 `unsubscribe` then `subscribe`                                                                                                               | A `subscribe` to a topic the client already holds sends no packet ([31]); `unsubscribe` forgets the topic first ([32])                                                                                                                 |
| Ack a command only after its QoS 1 publish completes (AC-9)                                                                        | mqtt `publishAsync` resolves on PUBACK                                                                                                                   | While disconnected it stores the packet and waits instead of failing ([33]); the bridge publishes only while connected                                                                                                                 |

## Defaults chosen by the agent

- **Names.** The services stay `device-ingest` (the bridge) and `devices`, as you asked. The new
  contract package is `@home-on/devices-contract`, which avoids the name collision in today's
  contract package ([c18]).
- **Queues.** All queues are classic durable queues. Research found quorum queues heavier and
  without benefit on a single node [12].
- **Layers in the bridge.** The bridge has no database, so it has no repository layer. A
  `forwarding` module follows `index` -> `handlers` -> `services` ([c20]):
  - `index` wires the MQTT and AMQP listeners.
  - `handlers` receive a message.
  - `services` validate it and map between topic and routing key.
  - `src/mqtt/` and `src/amqp/` stay infrastructure at `src/` root.
- **Layers in `devices`.** Ack, retry and dead-lettering live in its `src/amqp/` consumer
  wrapper. Handlers stay as they are and simply throw, and the wrapper classifies the error (D-8).
- **Bridge subscriptions.** The bridge subscribes on MQTT only to discovery and telemetry. It never
  subscribes to the commands topics, so a command it publishes on MQTT cannot come back as a
  command message (AC-21).
- **Discovery that names another device (added after the review of the finished branch).** The
  bridge drops a discovery whose topic device ID differs from the payload's `device_id`, and logs
  it. `devices` stores by the payload's ID, so without the check one device could overwrite the
  entry of another.
- **Bridge consumer.** The bridge consumes commands with a prefetch of 1, so at most one command
  is handed to MQTT at a time. It publishes a command only while MQTT is connected, and acks it
  only after the MQTT QoS 1 publish completes. It publishes with retain off, because commands are
  idempotent ([c5]).
  - A command whose routing key cannot be mapped, whose headers disagree with the key, or whose
    body fails the schema is rejected to the dead-letter queue, and its body is logged.
  - While MQTT is disconnected, the bridge cancels its command consumer and resumes once MQTT is
    back. The commands wait in RabbitMQ (where D-6 expires them), not in Node memory.
    This also holds when MQTT drops while RabbitMQ has not confirmed the consumer yet. The library
    sends no cancel then, so the bridge sends one on the channel itself.
- **Commands without ID headers.** A command with missing ID headers is accepted, because the
  routing key is authoritative and only headers that disagree with it are dead-lettered.
- **Commands delivered while MQTT is down.** A command delivered while MQTT is already
  disconnected (in flight when the consumer is cancelled) is nacked with requeue, so it waits in
  RabbitMQ where the D-6 TTL still applies.
- **Unconfirmed publishes.** The bridge allows at most 100 discovery publishes waiting for a
  confirm. A publish past that limit counts as failed, and D-7 applies. This bounds memory while
  RabbitMQ is slow or blocked.
- **MQTT session.** The bridge's MQTT session stays clean. Discovery and telemetry arrive at QoS
  0, so there is no MQTT acknowledgement to delay ([c5]).
- **Upsert writes.** Today the upsert rewrites every row on conflict ([c19]). This feature
  changes it to rewrite a row only when a value changed: each `onConflictDoUpdate` on the four
  tables gets a `setWhere` comparing every updated column with `IS DISTINCT FROM`. A replayed
  discovery then creates no new row versions, index entries or vacuum work. It is not free:
  "all rows will be locked when the `ON CONFLICT DO UPDATE` action is taken" [24], and a lock is a
  small write. AC-13 observes this through each row's unchanged `xmin` (the Postgres ID of the
  transaction that last wrote the row).
- **Health endpoint.** The bridge has no Express app and no database. A small HTTP `GET /health`
  on `APP_PORT`, the same variable the services already use, answers 200 only when both broker
  connections are up. It is a default
  rather than a decision because only the compose healthcheck uses it. It is published to the
  host in neither compose file.
- **Retry delay reset.** The bridge resets the replay retry delay to 5 s once a replay finishes with
  every discovery confirmed.
- **Telemetry log.** The hard-coded telemetry log for `test_sensors/ultrasonic_sensor` is
  removed ([c12]).
- **Env.** `ENV_AMQP_URL` goes in `.env.shared.example`, because both services read it ([c13]).
  `services/devices/.env.example` gets the `POSTGRES_*` connection variables. The D-9 database
  name is fixed in the service's code, as it was in device-ingest, so the example has no
  `POSTGRES_DB` (review round 3). Only the Postgres container in `compose.system.yml` sets it, to
  create the database.
- **Settings in `compose.yml` (added after the review of the finished branch).** `compose.yml` passes
  `.env.shared` and each service's `.env` in with `env_file`, and `tooling.md` lists what it needs to
  run. The brokers and Postgres stay out of it. The same files are also found from the built output,
  where the paths used to point to the wrong folder. The system stack resets `env_file`, so a
  developer's settings cannot leak into the tests, and `.dockerignore` keeps env files out of images.
- **RabbitMQ in the system stack.** It uses a named volume, a fixed `hostname`, a
  `rabbitmq-diagnostics -q ping` healthcheck and no published AMQP port. The bridge and `devices`
  start after it is healthy. The fixed hostname matters because RabbitMQ "stores data based on
  what it calls the "Node Name", which defaults to the hostname" [25]. The local `docker run`
  command in `tooling.md` uses `--hostname` for the same reason.
- **Integration tests.** They run RabbitMQ through Testcontainers' `GenericContainer` and purge
  the queues before each test, just as retained MQTT messages are cleared today ([c14]).
  - `vitest.config.mts` gets an `integration:devices` project and an `integration:device-ingest`
    project for the bridge.
  - The bridge's tests declare `devices.discovery` themselves, because `devices` does not run
    there (D-4).
  - AC-17 waits out the real 30 s TTL. The TTL is a fixed queue argument, so it is not shortened
    for tests.
  - `tests/system/setup/globalSetup.ts` looks up the API port on `devices` instead of
    `device-ingest`.
- **Docs.** These are updated: `docs/architecture.md`, `docs/conventions/backend.md`,
  `testing.md`, `tooling.md` (local RabbitMQ), `contracts.md` (the DTO path) and `repository.md`
  (the example service name), the status rows in `docs/goals.md` that this feature changes, the
  service commands line in `CLAUDE.md`, and the DTO import in
  `tests/system/stack.system.test.ts`. A new `docs/conventions/amqp.md` holds the D-2 contract and
  the delivery rules, as `mqtt.md` does for MQTT.

- **Telemetry in flight.** The bridge drops a telemetry reading while RabbitMQ blocks publishers,
  or once 100 telemetry publishes are waiting. Without a cap, a blocked but connected broker would
  let readings pile up in Node memory, which D-7 A rules out.
- **Shutdown wait.** On `stop()` the bridge cancels its command consumer and waits up to 2 s for a
  command in flight to be acked or requeued. After that it closes the MQTT connection without waiting
  for the publish, so a hung one cannot block shutdown, and the command returns to its queue.
  A broker that does not answer the disconnect either is cut off after 1 s.
  After the review of the finished branch, both services really call `stop()` on `SIGTERM` and
  `SIGINT`, and `devices` then closes its database pool. A stop that takes longer than 8 s exits with
  an error. `compose.yml` sets a grace period of 10 s, because Docker's default is shorter on some
  machines.

## Acceptance criteria

| ID    | Criterion                                                                                                                                                                                                                                                   | Layer             | Test                                                                                                                                                                                                |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1  | Each event type's topic maps to its routing key and headers. A topic with a dot in a segment, a missing segment or an extra segment is rejected                                                                                                             | unit              | `services/device-ingest/src/server.test.ts`                                                                                                                                                         |
| AC-2  | On every connect, each service declares the exchanges it uses, the `dead-letter` queue and its own queue, with the arguments for TTL, dead-letter exchange and dead-letter cap                                                                              | unit              | `libs/amqp/index.test.ts`, `services/devices/tests/integration/discovery.int.test.ts`, `services/device-ingest/src/server.test.ts`, `services/device-ingest/tests/integration/commands.int.test.ts` |
| AC-3  | A valid discovery published on MQTT reaches `devices.discovery` with the unchanged body, the mapped routing key, the ID headers and persistence                                                                                                             | integration       | `services/device-ingest/tests/integration/forwarding.int.test.ts`                                                                                                                                   |
| AC-4  | A discovery retained on MQTT before the bridge started reaches `devices.discovery` once the bridge starts                                                                                                                                                   | integration       | `services/device-ingest/tests/integration/forwarding.int.test.ts`                                                                                                                                   |
| AC-5  | A valid telemetry event is published transient and without `mandatory`. It is dropped, not buffered, while the AMQP connection is down                                                                                                                      | unit              | `services/device-ingest/src/server.test.ts`                                                                                                                                                         |
| AC-6  | A payload that is not JSON or fails its schema is logged and never published                                                                                                                                                                                | integration       | `services/device-ingest/tests/integration/forwarding.int.test.ts`, `services/device-ingest/src/server.test.ts`                                                                                      |
| AC-7  | A failed, nacked, timed-out or returned discovery publish makes the bridge re-subscribe to MQTT discovery when the AMQP connection comes back, when it is unblocked, or when the retry timer fires on a healthy connection                                  | unit, integration | `services/device-ingest/src/server.test.ts`, `services/device-ingest/tests/integration/discoveryReplay.int.test.ts`, `services/device-ingest/tests/integration/forwarding.int.test.ts`              |
| AC-8  | A discovery publish past 100 unconfirmed counts as failed                                                                                                                                                                                                   | unit              | `services/device-ingest/src/server.test.ts`                                                                                                                                                         |
| AC-9  | A command message on AMQP is published to `home-on/v1/commands/<device>/<component>/<command>` at QoS 1 without retain, and is acked only after that publish completes                                                                                      | integration       | `services/device-ingest/tests/integration/commands.int.test.ts`, `services/device-ingest/src/server.test.ts`                                                                                        |
| AC-10 | A command with an invalid body, an unmappable routing key, or headers that disagree with the key ends up in the dead-letter queue and is not published on MQTT                                                                                              | integration       | `services/device-ingest/tests/integration/commands.int.test.ts`, `services/device-ingest/src/server.test.ts`                                                                                        |
| AC-11 | While MQTT is disconnected the bridge consumes no commands and publishes none, with at most one in flight, and resumes once MQTT is back                                                                                                                    | unit, integration | `services/device-ingest/src/server.test.ts`, `services/device-ingest/tests/integration/mqttRestart.int.test.ts`, `services/device-ingest/tests/integration/consumerStart.int.test.ts`               |
| AC-12 | `devices` upserts a discovery from its queue, and `GET /discovery/devices` returns it                                                                                                                                                                       | integration       | `services/devices/tests/integration/discovery.int.test.ts`                                                                                                                                          |
| AC-13 | The same discovery delivered twice leaves exactly one device, and every row's `xmin` is unchanged after the second delivery                                                                                                                                 | integration       | `services/devices/tests/integration/discovery.int.test.ts`                                                                                                                                          |
| AC-14 | A discovery published while `devices` is stopped, after its queue was first declared, is stored once `devices` starts again                                                                                                                                 | integration       | `services/devices/tests/integration/discovery.int.test.ts`                                                                                                                                          |
| AC-15 | A message that is not JSON, and a JSON message whose rows the database rejects, both go to the dead-letter queue and are not redelivered                                                                                                                    | integration       | `services/devices/tests/integration/discovery.int.test.ts`                                                                                                                                          |
| AC-16 | While the repository throws a connection error or `57P01`, the message stays unacked, is retried with a delay that doubles up to 30 s, and is stored once the repository succeeds. The same holds when the connection really dies while the upsert holds it | unit, integration | `services/devices/src/amqp/consumer.test.ts`, `services/devices/tests/integration/connectionLoss.int.test.ts`                                                                                       |
| AC-17 | The command queue expires messages after the D-6 TTL into the dead-letter queue                                                                                                                                                                             | integration       | `services/device-ingest/tests/integration/commands.int.test.ts`                                                                                                                                     |
| AC-18 | `GET /health` on the bridge answers 200 only while both broker connections are up                                                                                                                                                                           | unit              | `services/device-ingest/src/server.test.ts`                                                                                                                                                         |
| AC-19 | Every schema is still covered by the contract tests after the code moves                                                                                                                                                                                    | contract          | `tests/contract/events.test.ts`                                                                                                                                                                     |
| AC-20 | A virtual device's discovery appears in `GET /discovery/devices` on the compose stack within 5 s                                                                                                                                                            | system            | `tests/system/stack.system.test.ts`                                                                                                                                                                 |
| AC-21 | A message on a `home-on/v1/commands/` topic is never published to AMQP by the bridge                                                                                                                                                                        | unit              | `services/device-ingest/src/server.test.ts`                                                                                                                                                         |
| AC-22 | `devices` reports healthy only after it has declared its exchanges and queue                                                                                                                                                                                | integration       | `services/devices/tests/integration/discovery.int.test.ts`                                                                                                                                          |
| AC-23 | On the compose stack, RabbitMQ reports the configured memory watermark and free-disk limit                                                                                                                                                                  | system            | `tests/system/rabbitmq.system.test.ts`                                                                                                                                                              |
| AC-24 | Started while the database is missing, not migrated, refuses the password or does not answer, `devices` consumes nothing and dead-letters nothing. It stores the waiting discoveries once the database is usable                                            | integration       | `services/devices/tests/integration/startup.int.test.ts`                                                                                                                                            |
| AC-25 | A discovery whose payload names another device than its topic is logged and never published                                                                                                                                                                 | unit              | `services/device-ingest/src/server.test.ts`                                                                                                                                                         |
| AC-26 | `docker stop` ends both images with exit code 0 within the grace period, also while they still wait for the database or RabbitMQ                                                                                                                            | system            | `tests/system/shutdown.system.test.ts`, `libs/service-runtime/run.test.ts`                                                                                                                          |

## Known gaps

- `fixme:` firmware sends `max_value 0` for metrics without a maximum. It reaches the registry
  unchanged ([c15]).
- `fixme:` optional schema fields are always sent by firmware ([c16]). The bridge validates
  exactly what firmware sends today.
- **Out-of-order discovery.** A replay always carries Mosquitto's latest retained payload, so it
  is current when it is sent. A live update and a replay that interleave in the queue can still
  reorder, leaving the older one stored until the next announce. D-7 A replays make this a little
  more likely. Assumption: rare, because devices announce on boot only.
- **Mosquitto persistence.** Mosquitto keeps retained messages in memory unless persistence is
  enabled, so a Mosquitto crash loses them until the devices re-announce. Assumption: persistence
  is off by default (mosquitto.org was unreachable during research). Reading `mosquitto.conf(5)`
  would confirm it. Unchanged by this feature.
- **Reconnects are tested per service, not on the whole stack.** Integration tests restart RabbitMQ
  and Mosquitto under the bridge and stop Postgres under `devices`, on fixed host ports. A restart of the system
  stack's containers is still only checked by hand.
- **Fresh RabbitMQ (D-4 C).** On a first install or a wiped RabbitMQ volume, a discovery the bridge
  publishes before `devices` has ever declared its queue is returned. It reaches `devices` with
  the next replay, within the retry timer's delay (up to 5 minutes), or sooner if the device
  re-announces. The system test is not affected, because it announces after the whole stack is
  healthy.
- **Requeue loop on a failed command publish.** If an MQTT publish fails while the connection
  stays up, the bridge requeues the command and receives it again at once. This can repeat for up
  to the D-6 TTL of 30 s, because a requeued message keeps its original expiry. Assumption: rare,
  because a publish almost only fails when the connection drops, which pauses the consumer.
- **The dead-letter cap (D-11) has no automated test.** It is a queue argument, and AC-2 checks
  that it is declared.
- **Latency.** It is measured only for discovery (AC-20), and on the development PC, not the Pi.
  Command latency is measured once a command producer exists.
- **Global prefetch on RabbitMQ 4.3+.** "At most one command in flight" relies on a channel-wide
  prefetch, which RabbitMQ 4.3 deprecates and disables by default ([28]). The pinned image is 4.1,
  so nothing breaks today, but upgrading RabbitMQ needs either the deprecated feature allowed or a
  different way to hold back the next command.
- **RAM.** RabbitMQ's RAM use, the D-10 limits and the two Node services' memory are unmeasured on
  the Pi.

[c1]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/services/device-ingest/src/mqtt/index.ts#L30-L40
[c2]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/docs/goals.md#L11-L16
[c3]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/docs/architecture.md#L15-L18
[c4]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/generated/events.ts#L1-L133
[c5]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/docs/conventions/mqtt.md#L5-L31
[c6]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/services/device-ingest/src/mqtt/index.ts#L62-L102
[c7]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/docs/conventions/repository.md#L18-L19
[c9]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/services/device-ingest/src/db/index.ts#L1-L4
[c10]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/services/device-ingest/drizzle.config.ts#L1-L15
[c11]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/compose.system.yml#L37-L53
[c12]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/services/device-ingest/src/server.ts#L18-L20
[c13]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/services/device-ingest/src/envConfig.ts#L1-L9
[c14]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/docs/conventions/testing.md#L67-L75
[c15]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/libs/virtual-device/cli.ts#L30-L36
[c16]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/helpers/cppHeaderBuilder.ts#L80-L82
[c17]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/config/schemas/discovery-event.json#L5-L12
[c18]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/services/device-ingest/contract/package.json#L2
[c19]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/services/device-ingest/src/discovery/repository/devices.ts#L31-L105
[c20]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/docs/conventions/backend.md#L17-L30
[c21]: https://github.com/bylski/HomeON/blob/4b753468ab52269bf468b4e6b4acd758d5ccba9c/docs/goals.md#L15
[1]: https://github.com/cody-greene/node-rabbitmq-client/blob/7344c8557ae38f48bf79ee7efdd3f67d61762dd1/README.md 'rabbitmq-client README: “Automatically re-connect, re-subscribe, or retry publishing”'
[2]: https://registry.npmjs.org/rabbitmq-client 'npm registry rabbitmq-client: “5.1.0”'
[3]: https://registry.npmjs.org/amqplib 'npm registry amqplib: “"types":"./index.d.ts"”'
[4]: https://github.com/amqp-node/amqplib/blob/0bf17a010d2ecd4ef79d01998cd83224e68312c7/CHANGELOG.md 'amqplib CHANGELOG: “connectWithRecoveryPromise”'
[5]: https://github.com/cloudamqp/amqp-client.js/blob/8a5222efc9d805c00bfdfd76b04901447e790aec/README.md 'cloudamqp/amqp-client.js README: “AMQP 0-9-1 TypeScript client both for Node.js and browsers (using WebSocket)”'
[6]: https://www.rabbitmq.com/docs/mqtt 'RabbitMQ MQTT plugin (fetched paraphrase): topics "cities/london" become routing key "cities.london" via topic exchange amq.topic'
[7]: https://www.rabbitmq.com/docs/publishers 'RabbitMQ Publishers: “The publisher must have a returned message handler set up in order to handle the return”'

[8]: https://www.rabbitmq.com/docs/confirms 'RabbitMQ confirms: “For unroutable messages, the broker will issue a confirm once the exchange verifies a message won't route to any queue”'
[9]: https://www.rabbitmq.com/docs/dlx 'RabbitMQ Dead Letter Exchanges: “If it is missing then, the messages are silently dropped.”'
[10]: https://github.com/mqttjs/MQTT.js/blob/0ceae419ff0542105fa258b3ae9760798db7b44d/README.md 'MQTT.js README: “automatically subscribed again”'
[11]: https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html 'MQTT 3.1.1: “MUST be sent to the subscriber”'
[12]: https://www.rabbitmq.com/docs/quorum-queues 'RabbitMQ quorum queues: “Starting with RabbitMQ 4.0, the delivery limit for quorum queues defaults to 20.”'
[13]: https://www.rabbitmq.com/docs/memory 'RabbitMQ memory: “a resource alarm will be triggered on this and eventually all other cluster nodes to block publishers.”'
[14]: https://github.com/docker-library/official-images/blob/03517d444447feba9349a0f7d844828816a2c0eb/library/rabbitmq 'docker official-images library/rabbitmq: “Architectures: amd64, arm32v7, arm64v8, ppc64le, s390x”'
[15]: https://www.rabbitmq.com/docs/access-control 'RabbitMQ access control: “Permissions are expressed as a triple of regular expressions”'
[16]: https://www.rabbitmq.com/docs/definitions 'RabbitMQ definitions: “If a blank (uninitialised) node imports a definition file, it will not create the default virtual host and user.”'
[17]: https://www.rabbitmq.com/docs/ttl 'RabbitMQ TTL: “Only when expired messages reach the head of a queue will they actually be discarded (marked for deletion).”'
[18]: https://www.rabbitmq.com/docs/disk-alarms 'RabbitMQ disk alarms: “By default 50MB is required to be free on the database partition”'
[19]: https://www.rabbitmq.com/docs/queues 'RabbitMQ queues: “remain immutable over the entire lifetime of the queue”'
[20]: https://www.rabbitmq.com/docs/consumers 'RabbitMQ consumers: “The default timeout is 30 minutes”'
[21]: https://registry.npmjs.org/amqp-connection-manager 'npm registry amqp-connection-manager: “5.0.1”'
[22]: https://github.com/jwalton/node-amqp-connection-manager/blob/8ee602835c4ef457a510ac5ff3476c102f0d7556/README.md 'amqp-connection-manager README: “queues messages in memory until we reconnect”'
[23]: https://github.com/amqp-node/amqplib/blob/0bf17a010d2ecd4ef79d01998cd83224e68312c7/CHANGELOG.md 'amqplib CHANGELOG v0.10.6: “Use a frame_max of 131072 by default for RabbitMQ 4.1.0 compatibility”'
[24]: https://www.postgresql.org/docs/current/sql-insert.html 'PostgreSQL INSERT: “all rows will be locked when the”'
[25]: https://hub.docker.com/_/rabbitmq 'rabbitmq Docker image: “which defaults to the hostname”'
[26]: https://github.com/jwalton/node-amqp-connection-manager/blob/8ee602835c4ef457a510ac5ff3476c102f0d7556/src/ChannelWrapper.ts#L436-L446 'amqp-connection-manager ChannelWrapper.ts: “this._consumers.map((c) => this._reconnectConsumer(c))”'
[27]: https://github.com/jwalton/node-amqp-connection-manager/blob/8ee602835c4ef457a510ac5ff3476c102f0d7556/src/ChannelWrapper.ts#L833-L843 'amqp-connection-manager ChannelWrapper.ts: “this._consumers.splice(idx, 1);”'
[28]: https://www.rabbitmq.com/docs/consumer-prefetch 'RabbitMQ consumer prefetch: “deprecated and disabled by default starting with RabbitMQ 4.3”'
[29]: https://github.com/jwalton/node-amqp-connection-manager/blob/8ee602835c4ef457a510ac5ff3476c102f0d7556/src/ChannelWrapper.ts#L846-L849 'amqp-connection-manager ChannelWrapper.ts: “this._channel?.ack(message, allUpTo);”'
[30]: https://www.rabbitmq.com/docs/confirms 'RabbitMQ confirms: “deliveries must be acknowledged on the same channel they were received on”'
[31]: https://github.com/mqttjs/MQTT.js/blob/1019eff7bffbef34b30d6260d46a6c2b1bb23f0a/src/lib/client.ts#L1494-L1497 'MQTT.js client.ts: “this._resubscribeTopics[topic].qos < subOptions.qos ||”'
[32]: https://github.com/mqttjs/MQTT.js/blob/1019eff7bffbef34b30d6260d46a6c2b1bb23f0a/src/lib/client.ts#L1779-L1782 'MQTT.js client.ts: “delete this._resubscribeTopics[topic2]”'
[33]: https://github.com/mqttjs/MQTT.js/blob/1019eff7bffbef34b30d6260d46a6c2b1bb23f0a/src/lib/client.ts#L2419-L2422 'MQTT.js client.ts: “client not connected. Storing packet offline.”'
[34]: https://github.com/jwalton/node-amqp-connection-manager/blob/8ee602835c4ef457a510ac5ff3476c102f0d7556/src/ChannelWrapper.ts 'amqp-connection-manager ChannelWrapper.ts: “Wait for another reconnect to create a new channel.”'
[35]: https://github.com/jwalton/node-amqp-connection-manager/blob/8ee602835c4ef457a510ac5ff3476c102f0d7556/src/AmqpConnectionManager.ts 'amqp-connection-manager AmqpConnectionManager.ts: “If we have a connection, close it and immediately connect again.”'
[36]: https://github.com/amqp-node/amqplib/blob/0bf17a010d2ecd4ef79d01998cd83224e68312c7/lib/channel.js 'amqplib channel.js: “Any remote closure is an error to us.”'
[37]: https://github.com/amqp-node/amqplib/blob/0bf17a010d2ecd4ef79d01998cd83224e68312c7/lib/safe_emit.js 'amqplib safe_emit.js: “throw e;”'
