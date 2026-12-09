'use strict';

const fs = require('fs');
const crypto = require('crypto');

module.exports = function clientVersion (app, bundleFile, stylesheetFile,
  templateFile, browserLoaderFile) {
  var version = null;
  var files = [bundleFile, stylesheetFile, templateFile, browserLoaderFile]
    .filter(Boolean);
  if (bundleFile && files.every(file => fs.existsSync(file))) {
    var hash = crypto.createHash('sha256');
    files.forEach(file => hash.update(fs.readFileSync(file)));
    version = hash.digest('hex');
  }

  app.locals.clientVersion = version;
  app.get('/client-version.json', function versionResponse (req, res) {
    res.set('Cache-Control', 'no-store');
    res.status(version ? 200 : 503).json({ version });
  });
};
