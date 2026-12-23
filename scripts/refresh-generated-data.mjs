#!/usr/bin/env node
import { runUpdateProductsCli } from './update-products-from-issues.mjs';
import { runGenerateStatisticsCli } from './generate-release-statistics.mjs';
import { processIssues } from '../reference/process_issues.mjs';

processIssues();
await runUpdateProductsCli();
await runGenerateStatisticsCli();
