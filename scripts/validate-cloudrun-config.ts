import path from 'path';
import { fileURLToPath } from 'url';
import {
  REQUIRED_SECRET_MANAGER_SECRETS,
  validateCloudRunEnvYamlFile,
  validateDeploymentArtifacts,
} from '../src/server/deployConfigValidator';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function parseCliArgs(argv: string[]) {
  let envFile = path.join(ROOT_DIR, 'deploy', 'cloudrun.env.yaml');
  let allowTemplate = false;
  let pubsubAudience: string | undefined;
  let availableSecrets: string[] | undefined;

  for (const arg of argv) {
    if (arg.startsWith('--env-file=')) {
      const raw = arg.slice('--env-file='.length).trim();
      envFile = path.isAbsolute(raw) ? raw : path.resolve(ROOT_DIR, raw);
    } else if (arg === '--allow-template') {
      allowTemplate = true;
    } else if (arg.startsWith('--pubsub-audience=')) {
      pubsubAudience = arg.slice('--pubsub-audience='.length).trim();
    } else if (arg.startsWith('--available-secrets=')) {
      availableSecrets = arg
        .slice('--available-secrets='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  return { envFile, allowTemplate, pubsubAudience, availableSecrets };
}

function main() {
  const { envFile, allowTemplate, pubsubAudience, availableSecrets } = parseCliArgs(
    process.argv.slice(2)
  );

  const envReport = validateCloudRunEnvYamlFile(envFile, {
    allowTemplatePlaceholders: allowTemplate,
    pubsubPushAudience: pubsubAudience,
    availableSecretNames: availableSecrets,
  });
  const artifactReport = validateDeploymentArtifacts(ROOT_DIR);

  const allErrors = [...envReport.errors, ...artifactReport.errors];
  const allWarnings = [...envReport.warnings, ...artifactReport.warnings];

  console.log('=== VISCANER Cloud Run Pre-Deployment Validator (WP-09.2) ===');
  console.log(`Env file   : ${path.relative(ROOT_DIR, envFile)}`);
  console.log(`Mode       : ${allowTemplate ? 'template-audit (placeholders allowed)' : 'strict pre-deploy (placeholders blocked)'}`);
  console.log(`Env keys   : ${envReport.checkedKeys}`);
  console.log(`Req secrets: ${REQUIRED_SECRET_MANAGER_SECRETS.join(', ')}`);

  if (allWarnings.length > 0) {
    console.log('\nWARNINGS:');
    for (const w of allWarnings) {
      console.log(`  [WARN] ${w.code}: ${w.message}`);
    }
  }

  if (allErrors.length > 0) {
    console.error('\nERRORS (DEPLOYMENT BLOCKED):');
    for (const e of allErrors) {
      console.error(`  [ERROR] ${e.code}: ${e.message}`);
    }
    process.exit(1);
  }

  console.log('\nRESULT: PASS — Konfigurasi infrastruktur valid dan aman.');
}

main();
