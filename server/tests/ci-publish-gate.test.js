import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const publishStart = workflow.indexOf('  publish:\n');
const publishJob = publishStart < 0 ? '' : workflow.slice(publishStart);

function enabled(event, ref, input) {
  return event === 'workflow_dispatch' && ref === 'refs/heads/main' && input === true;
}

test('publish job is explicitly gated by the real workflow dispatch opt-in', () => {
  assert.match(workflow, /workflow_dispatch:\n {4}inputs:\n {6}publish_azure:[\s\S]*?type: boolean\n {8}default: false/);
  assert.ok(publishJob, 'publish job exists in workflow');
  assert.match(publishJob, /if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && inputs\.publish_azure == true/);
  assert.equal(enabled('workflow_dispatch', 'refs/heads/main', true), true);
  assert.equal(enabled('workflow_dispatch', 'refs/heads/main', false), false);
  assert.equal(enabled('workflow_dispatch', 'refs/heads/main', undefined), false);
  assert.equal(enabled('push', 'refs/heads/main', true), false);
  assert.equal(enabled('pull_request', 'refs/heads/main', true), false);
  assert.equal(enabled('workflow_dispatch', 'refs/heads/feature', true), false);
});
