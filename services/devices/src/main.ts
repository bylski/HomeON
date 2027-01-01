import './envConfig.js' // keep at the top to make sure envs are available inside other imports
import { runService } from '@home-on/service-runtime/run'
import { closeDatabase } from './db/index.js'
import { start } from './server.js'

await runService(async () => {
  const { stop } = await start(+(process.env.APP_PORT ?? 3000))
  return {
    stop: async () => {
      await stop()
      // here and not in stop(), because the pool is created once per process, not per start
      await closeDatabase()
    },
  }
})
