const { app } = require('electron'); console.log('start', process.argv.join(' ')); app.whenReady().then(() => { console.log('ready'); app.exit(0); });
