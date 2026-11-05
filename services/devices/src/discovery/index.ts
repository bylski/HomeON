import { Router } from 'express'
import { getDevices } from './handlers/getDevices.js'

export const router = Router()

router.get('/devices', async (req, res) => {
  await getDevices(req, res)
})

export { default as handleDiscovery } from './handlers/handleDiscovery.js'
