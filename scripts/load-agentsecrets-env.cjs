'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const CANONICAL = {
  G_CLIENT_EMAIL: 'GOOGLE_SERVICE_ACCOUNT_FRANCHISEE_EMAIL',
  G_PRIVATE_KEY: 'GOOGLE_SERVICE_ACCOUNT_FRANCHISEE_PRIVATE_KEY',
  G_SHEET_ID: 'GOOGLE_SHEETS_FRANCHISEE_SHEET_ID',
  G_DOC_ID: 'GOOGLE_DOCS_FRANCHISEE_DOC_ID',
};

function parseEnvFile(filePath) {
  const env = {};
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

function loadLegacyEnvFile(startDir) {
  let cur = startDir;
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(cur, '.env');
    if (fs.existsSync(candidate)) {
      const env = parseEnvFile(candidate);
      for (const [key, value] of Object.entries(env)) {
        if (process.env[key] === undefined || process.env[key] === '') process.env[key] = value;
      }
      return;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function loadAgentSecretsEnv(callerFile, requiredKeys = []) {
  for (const [legacy, canonical] of Object.entries(CANONICAL)) {
    if ((!process.env[legacy] || !String(process.env[legacy]).trim()) && process.env[canonical]) {
      process.env[legacy] = process.env[canonical];
    }
  }

  if (callerFile) {
    loadLegacyEnvFile(path.dirname(path.resolve(callerFile)));
  }

  const missing = requiredKeys.filter((key) => !process.env[key] || !String(process.env[key]).trim());
  if (missing.length === 0) return;

  if (process.env.AGENTSECRETS_FRANCHISEE_REEXEC === '1') {
    throw new Error('AgentSecrets injection did not provide required env: ' + missing.join(', '));
  }
  if (!callerFile || !fs.existsSync(callerFile)) {
    throw new Error('AgentSecrets env loader requires an existing caller script file');
  }

  const result = spawnSync(
    'agentsecrets',
    ['env', '--', process.execPath, callerFile, ...process.argv.slice(2)],
    {
      stdio: 'inherit',
      env: { ...process.env, AGENTSECRETS_FRANCHISEE_REEXEC: '1' },
    }
  );
  if (result.error) {
    throw new Error('Failed to launch agentsecrets env: ' + result.error.message);
  }
  process.exit(typeof result.status === 'number' ? result.status : 1);
}

module.exports = loadAgentSecretsEnv;
