'use strict'
const writeEnabled = () =>
  process.env.ATTENDANCE_COMP_TIME_SHORTENING_WRITE_ENABLED === 'true'
module.exports = { writeEnabled }
