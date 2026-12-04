'use strict';

const fs = require('fs');
const crypto = require('crypto');

module.exports = function clientVersion (app, bundleFile, stylesheetFile,
  templateFile) {
  var version = null;
  if (fs.existsSync(bundleFile) &&
      (!stylesheetFile || fs.existsSync(stylesheetFile)) &&
      (!templateFile || fs.existsSync(templateFile))) {
    var hash = crypto.createHash('sha256').update(fs.readFileSync(bundleFile));
    if (stylesheetFile) hash.update(fs.readFileSync(stylesheetFile));
    if (templateFile) hash.update(fs.readFileSync(templateFile));
    version = hash.digest('hex');
  }

  app.locals.clientVersion = version;
  app.get('/client-version.json', function versionResponse (req, res) {
    res.set('Cache-Control', 'no-store');
    res.status(version ? 200 : 503).json({ version });
  });
};
