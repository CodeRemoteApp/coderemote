// Terminals in tests start a plain shell. A login shell with the developer's own profile (prompt
// themes, version managers) can take seconds to start and time out the PTY tests under load.
if (process.platform !== 'win32') process.env.SHELL = '/bin/sh';
