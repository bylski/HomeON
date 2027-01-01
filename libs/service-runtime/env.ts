import path from 'node:path'
import dotenv from 'dotenv'

/**
 * Loads the shared env file of the repository and the service's own one, if they exist. A variable
 * the environment already has wins. `sourceDir` is the service's `src` folder, also when it runs
 * from the built output, where that folder sits one level deeper.
 */
export const loadServiceEnv = (sourceDir: string) => {
  const parent = path.dirname(sourceDir)
  const serviceRoot = path.basename(parent) === 'dist' ? path.dirname(parent) : parent
  dotenv.config({
    path: [path.resolve(serviceRoot, '../../.env.shared'), path.resolve(serviceRoot, '.env')],
  })
}
