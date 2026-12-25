import { runCognitionMemoryVerification } from '../dist/verification/cognition-memory-verification.js'

const report = await runCognitionMemoryVerification(process.cwd())
console.log(JSON.stringify(report, null, 2))
if (!report.passed) {
  process.exitCode = 1
}
