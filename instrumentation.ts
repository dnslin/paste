export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    if (process.env.NEXT_PHASE !== 'phase-production-build') {
      const { assertProductionCredentials } = await import('@/lib/runtime-credentials.mjs')
      assertProductionCredentials()
    }
    const { startFileCleanup } = await import('@/lib/file-cleanup-job')
    await startFileCleanup()
  }
}
