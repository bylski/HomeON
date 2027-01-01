# Architecture

```
 ESP devices ──MQTT──▶ Mosquitto ──▶ device-ingest ──AMQP──▶ RabbitMQ ──▶ devices ──▶ Postgres
 (firmware)   ◀──────                 (bridge)      ◀──────                    │
                                                                              │ REST
                                                                              ▼
                                                                          frontend
```

All server-side parts run as Docker containers on a Raspberry Pi 3B+ under Docker Compose.

## Communication

- **Devices speak MQTT, backend services speak AMQP.** The topic structure and delivery rules for
  MQTT are in [conventions/mqtt.md](conventions/mqtt.md); the addressing and delivery rules for
  AMQP are in [conventions/amqp.md](conventions/amqp.md).
- The **bridge** (`device-ingest`) is the only backend MQTT client. It carries device events up to
  RabbitMQ and commands back down to MQTT, so other services never subscribe to device topics.
  RabbitMQ gives services retries and dead letters, which MQTT does not.
- The frontend talks to services over REST.
- The three event types (discovery, telemetry, commands) are defined once in `config/schemas/` and
  generated into C++ and TypeScript. See [conventions/contracts.md](conventions/contracts.md).

## Services

### frontend (`services/frontend`)

A React (Vite) app. It is only the visual layer and fetches all its data from the services.
Currently a bare scaffold.

### device-ingest (`services/device-ingest`)

A stateless bridge between the devices' MQTT and the services' AMQP. It has no database and no
business logic:

- **upward:** validates discovery and telemetry from MQTT and publishes them to RabbitMQ.
- **downward:** validates command messages from RabbitMQ and publishes them to MQTT.
- **health:** answers `GET /health` for the compose healthcheck.

### devices (`services/devices`)

Owns the device registry:

- **discovery:** consumes discovery from RabbitMQ and upserts devices, their components, and
  metric/command metadata into Postgres. Exposes `GET /discovery/devices`.
- **startup:** waits until its database is reachable and migrated before it consumes anything.

### controller (planned, name TBD)

Owns everything about automations and the settings of individual devices.

## Firmware

A PlatformIO project in `firmware/`. Reusable libraries (`lib/WifiService`, `lib/Mqtt`) are
shared by all devices. Each physical device has its own folder in `devices/<device_id>/`.

## Open questions

- How pairing over mDNS fits in alongside MQTT discovery.
- OTA upload: how it's delivered and how it's secured.
- Security: TLS for MQTT and HTTP, how the frontend and APIs are authenticated.
- Where telemetry is stored (plain Postgres or a time-series extension) and which service owns it.
- Controller scope.
- Whether the MQTT broker, RabbitMQ and Postgres get added to `compose.yml`. Until then they run
  separately (see [conventions/tooling.md](conventions/tooling.md)).
- Whether the Pi runs a 32- or 64-bit OS. It decides the image platform (`linux/arm/v7` or
  `linux/arm64`) and the ARM build check still to be added to CI.
