#!/usr/bin/env node
import { runGreenfieldProjectionRunner } from '@redemeine/projection-transport/runner';
import { definitions } from './definitions.ts';

process.exitCode = await runGreenfieldProjectionRunner(definitions);
