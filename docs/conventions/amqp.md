# AMQP

RabbitMQ carries device events between the MQTT bridge and the other services. The payloads are the
schemas in `config/schemas`, unchanged. This file defines only the addressing and delivery around
them. Shared names and the dead-letter setup live in `libs/amqp`.

## Exchange and routing key

- One durable topic exchange, `home-on`.
- The routing key is the MQTT topic without its `home-on/` root, with `/` turned into `.`:
  `home-on/v1/telemetry/esp1/dist` becomes `v1.telemetry.esp1.dist`.
- IDs must not contain dots. The bridge rejects a topic whose segment does.
- Consumers bind with the `*` and `#` wildcards.

## Headers and properties

- Headers: `device_id`, plus `component_id` and `command` where the topic has them. They are taken
  from the topic, never from the payload. The bridge drops a discovery whose payload names another
  device than its topic, so consumers may trust the payload's ID.
- On the way back to MQTT the routing key is authoritative. A command whose headers disagree with
  its routing key is dead-lettered.
- Properties: `content_type` `application/json`, `type` set to the topic's event segment
  (`discovery`, `telemetry` or `commands`), `timestamp`, and `message_id`, a fresh UUID per
  publish. The `message_id` is for following one message through the logs, not a dedupe key.

## Queues and dead letters

| Queue                    | Bound to                           | Consumed by       |
| ------------------------ | ---------------------------------- | ----------------- |
| `devices.discovery`      | `v1.discovery.#`                   | devices           |
| `device-ingest.commands` | `v1.commands.#`                    | the bridge        |
| `dead-letter`            | the `home-on.dead-letter` exchange | (inspection only) |

- `home-on.dead-letter` is a fanout exchange bound to the `dead-letter` queue.
- The dead-letter queue has no dead-letter exchange of its own, so nothing loops. It keeps the
  newest 1000 messages and drops the oldest.
- A service that dead-letters a message logs its body, because the queue is bounded. An expired
  command is dead-lettered by RabbitMQ itself, so nothing logs it: it can only be read from the
  queue, until newer dead letters push it out.

## Delivery rules

| Event     | Persistent | Publisher waits for confirm | Why                                                       |
| --------- | ---------- | --------------------------- | --------------------------------------------------------- |
| discovery | yes        | yes                         | rare, and must not be lost; a failed confirm is recovered |
| telemetry | no         | no                          | frequent, and a new reading follows shortly               |
| commands  | yes        | yes                         | must not be lost                                          |

- Queues for discovery and commands are durable. Persistent messages cost a disk write each, which
  is why telemetry is transient.
- Command queues expire messages after 30 s and dead-letter them. A late command is worse than a
  lost one for a home device.
- Commands must be idempotent, as in [mqtt.md](mqtt.md).
- Consumers acknowledge after handling a message.
