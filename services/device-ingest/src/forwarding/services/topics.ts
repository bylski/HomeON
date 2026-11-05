import { TOPIC_PREFIXES } from '@home-on/generated/events'
import type { TopicPrefix } from '../../../contract/events.js'

const ROOT = 'home-on/'

/** the id segments a topic has after its prefix, named as the AMQP headers */
const ID_NAMES = {
  'home-on/v1/discovery/': ['device_id'],
  'home-on/v1/telemetry/': ['device_id', 'component_id'],
  'home-on/v1/commands/': ['device_id', 'component_id', 'command'],
} as const satisfies Record<TopicPrefix, readonly string[]>

export type MappedTopic = {
  prefix: TopicPrefix
  /** the event segment of the topic: `discovery`, `telemetry` or `commands` */
  type: string
  routingKey: string
  headers: Record<string, string>
}

/**
 * Maps an MQTT topic to the routing key and headers of docs/conventions/amqp.md. Returns
 * undefined for a topic of the wrong shape. Dots are refused because they would split a segment
 * of the routing key.
 */
export const mapTopic = (topic: string): MappedTopic | undefined => {
  const prefix = (TOPIC_PREFIXES as readonly string[]).find((candidate) =>
    topic.startsWith(candidate),
  ) as TopicPrefix | undefined
  if (!prefix) {
    return undefined
  }
  const ids = topic.slice(prefix.length).split('/')
  const names: readonly string[] = ID_NAMES[prefix]
  if (ids.length !== names.length || ids.some((id) => id === '' || id.includes('.'))) {
    return undefined
  }

  return {
    prefix,
    type: prefix.split('/')[2],
    routingKey: topic.slice(ROOT.length).replaceAll('/', '.'),
    headers: Object.fromEntries(names.map((name, index) => [name, ids[index]])),
  }
}
