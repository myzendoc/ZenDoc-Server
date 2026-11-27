#!/usr/bin/env node
/**
 * Grants or revokes a plan directly, for comped and test accounts that must not
 * touch Stripe. Database access only, same as admin provisioning.
 *
 *   node scripts/manageSubscription.js grant   --email a@b.com [--plan premium_monthly] [--days 90]
 *   node scripts/manageSubscription.js revoke  --email a@b.com
 *   node scripts/manageSubscription.js show    --email a@b.com
 *   node scripts/manageSubscription.js create-test --email a@b.com --first Ada [--last L] [--plan premium_monthly] [--days 90] [--password '...']
 */
import crypto from "crypto";
import mongoose from "mongoose";
import dotenv from "dotenv";
import { connectDatabase } from "../db.js";
import { User } from "../models/user.js";
import { getPlanCatalog } from "../services/billingService.js";
import { hashPasswordForScript } from "../services/userService.js";

dotenv.config();

const DEFAULT_PLAN = "premium_monthly";
const DEFAULT_DAYS = 90;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function resolvePlan(planKey) {
  const key = String(planKey || DEFAULT_PLAN).trim();
  const plan = getPlanCatalog().find((item) => item.key === key);
  if (!plan) {
    const keys = getPlanCatalog().map((item) => item.key).join(", ");
    throw new Error(`Unknown plan "${key}". Available: ${keys}`);
  }
  if (plan.key === "free") throw new Error('Use "revoke" to put an account back on free');
  return plan;
}

function generatePassword() {
  return crypto.randomBytes(18).toString("base64url");
}

async function requireUser(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) throw new Error("--email is required");
  const user = await User.findOne({ email: normalized });
  if (!user) throw new Error(`No user found for ${normalized}`);
  return user;
}

function periodEnd(days) {
  const span = Number(days ?? DEFAULT_DAYS);
  if (!Number.isFinite(span) || span <= 0) throw new Error("--days must be a positive number");
  return new Date(Date.now() + span * 24 * 60 * 60 * 1000);
}

// No Stripe ids are written, so nothing here can be mistaken for a real
// subscription or be cancelled by a webhook.
function applyGrant(user, plan, days) {
  user.subscriptionPlanKey = plan.key;
  user.subscriptionStatus = "active";
  user.subscriptionCurrentPeriodEnd = periodEnd(days);
  user.subscriptionCancelAtPeriodEnd = false;
}

function describe(user) {
  console.log(`${user.email} (${user._id})`);
  console.log(`  role:   ${user.role}  status: ${user.status}`);
  console.log(`  plan:   ${user.subscriptionPlanKey || "free"}`);
  console.log(`  state:  ${user.subscriptionStatus || "inactive"}`);
  console.log(`  until:  ${user.subscriptionCurrentPeriodEnd?.toISOString() || "n/a"}`);
  console.log(`  stripe: ${user.stripeCustomerId || "none (comped)"}`);
}

async function grant(args) {
  const user = await requireUser(args.email);
  const plan = resolvePlan(args.plan);
  applyGrant(user, plan, args.days);
  await user.save();
  console.log(`Granted ${plan.name} (${plan.key}) to ${user.email} until ${user.subscriptionCurrentPeriodEnd.toISOString()}`);
}

async function revoke(args) {
  const user = await requireUser(args.email);
  if (user.stripeSubscriptionId && !args.force) {
    throw new Error("This account has a Stripe subscription; cancel it in Stripe or pass --force");
  }
  user.subscriptionPlanKey = "free";
  user.subscriptionStatus = "inactive";
  user.subscriptionCurrentPeriodEnd = undefined;
  user.subscriptionCancelAtPeriodEnd = false;
  await user.save();
  console.log(`${user.email} is back on the free plan`);
}

async function show(args) {
  describe(await requireUser(args.email));
}

async function createTest(args) {
  const email = String(args.email || "").trim().toLowerCase();
  const firstName = String(args.first || "").trim();
  if (!email || !firstName) throw new Error("--email and --first are required");

  const existing = await User.findOne({ email });
  if (existing) throw new Error(`${email} already exists; use "grant" instead`);

  const plan = resolvePlan(args.plan);
  const password = typeof args.password === "string" ? args.password : generatePassword();
  if (password.length < 12) throw new Error("Passwords must be at least 12 characters");

  const user = new User({
    firstName,
    lastName: String(args.last || "").trim(),
    email,
    password: hashPasswordForScript(password),
    role: "provider",
    status: "active",
    // Provisioned out-of-band, so the address counts as already proven.
    verified: true,
    onboardingComplete: true,
  });
  applyGrant(user, plan, args.days);
  await user.save();

  console.log(`Created ${plan.name} test account`);
  describe(user);
  if (typeof args.password !== "string") console.log(`  password: ${password}`);
}

const COMMANDS = { grant, revoke, show, "create-test": createTest };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  const handler = COMMANDS[command];
  if (!handler) {
    console.error(`Usage: node scripts/manageSubscription.js <${Object.keys(COMMANDS).join("|")}> --email ...`);
    process.exitCode = 1;
    return;
  }
  await connectDatabase();
  try {
    await handler(args);
  } finally {
    await mongoose.connection.close();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
