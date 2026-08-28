// Post-build: route only the app + API through the Worker; everything else
// (landing page, _next assets, ocean data) serves statically from the CDN.
import { writeFileSync } from 'node:fs'
writeFileSync('dist/_routes.json', JSON.stringify({
  version: 1,
  include: ['/app', '/app/', '/api/*'],
  exclude: []
}))
console.log('routes: worker = /app, /api/* — all else static CDN')
