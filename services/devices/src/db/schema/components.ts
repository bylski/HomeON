import { integer, snakeCase, unique, varchar } from '@home-on/drizzle'
import { devices } from './devices.js'
import type { ComponentConfig } from '@home-on/generated/events'

// the enum is kept in step with the discovery schema by the satisfies check
const COMPONENT_TYPES = [
  'SENSOR',
  'SWITCH',
  'DISPLAY',
  'MOTOR',
  'SERVO',
  'LIGHT',
] as const satisfies readonly ComponentConfig['type'][]

export const components = snakeCase.table(
  'components',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    /** component ids can possibly overlap between devices */
    componentId: varchar({ length: 100 }).notNull(),
    deviceId: varchar({ length: 100 })
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),

    name: varchar({ length: 100 }).notNull(),
    type: varchar({
      enum: COMPONENT_TYPES,
    }).notNull(),
  },
  (table) => [unique('components_device_component_unique').on(table.deviceId, table.componentId)],
)

export type Component = typeof components.$inferSelect
export type NewComponent = typeof components.$inferInsert
