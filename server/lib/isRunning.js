/** Whether a process of this machine is there. Its number can belong to another one by now. */
module.exports = function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};
