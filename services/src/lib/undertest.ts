/**
 * Are we running under a test? Any of: the test runner's child marker, `--test` in this process's own
 * flags (--test-isolation=none runs tests in the runner itself), or the marker this module leaves for
 * every process a test spawns. Read once at load, so a test that deletes NODE_TEST_CONTEXT later is
 * still a test.
 */
const detected = !!process.env.NODE_TEST_CONTEXT
  || process.env.AIRLOCK_UNDER_TEST === '1'
  || process.execArgv.some((a) => a === '--test' || a.startsWith('--test-'))
if (detected) process.env.AIRLOCK_UNDER_TEST = '1'

export const underTest = (): boolean => detected || !!process.env.NODE_TEST_CONTEXT || process.env.AIRLOCK_UNDER_TEST === '1'
