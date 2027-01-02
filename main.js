'use strict';

if (require.main === module && process.argv.includes('--install')) {
    require('./lib/install')
        .runInstall()
        .then(() => process.exit(0))
        .catch(error => {
            console.error(`Zeekr install failed: ${error.message}`);
            process.exit(0);
        });
} else {
    const { createAdapter } = require('./lib/adapter');
    if (require.main === module) {
        createAdapter();
    } else {
        module.exports = (options = {}) => createAdapter(options);
    }
}
