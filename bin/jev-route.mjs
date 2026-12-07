#!/usr/bin/env node
import { runCli } from "../lib/jev-router/cli.ts";

process.exitCode = await runCli(process.argv.slice(2));
