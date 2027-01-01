import './envConfig.js' // keep at the top to make sure envs are available inside other imports
import { runService } from '@home-on/service-runtime/run'
import { start } from './server.js'

await runService(() => start(+(process.env.APP_PORT ?? 3000)))
