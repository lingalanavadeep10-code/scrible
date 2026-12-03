const { api } = require('../lib/auth');
module.exports = (req, res) => api(req, res, 'logout');
