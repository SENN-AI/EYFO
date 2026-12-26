// T01 deliberately starts no renderer, service or external tool.
const { app } = require('electron')

app.whenReady().then(() => app.quit())
