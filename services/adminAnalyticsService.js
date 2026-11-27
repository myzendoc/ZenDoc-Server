import { User } from "../models/user.js";
import { MeetingSession } from "../models/meetingSession.js";
import { SoapNote } from "../models/soapNote.js";
import { SessionParticipant } from "../models/sessionParticipant.js";
import { AuthSession } from "../models/authSession.js";
import { AuditLog } from "../models/auditLog.js";
import { getPlanCatalog } from "./billingService.js";

const ACTIVE_SUBSCRIPTION = ["active", "trialing"];

function windowStarts(now = new Date()) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const week = new Date(today);
  week.setDate(week.getDate() - 6);
  const month = new Date(today);
  month.setDate(month.getDate() - 29);
  return { today, week, month };
}

// Normalises every plan to a monthly figure so weekly and yearly plans compare.
function monthlyCents(planKey, catalog) {
  const plan = catalog.find((p) => p.key === planKey);
  if (!plan || !plan.amount) return 0;
  if (plan.interval === "week") return Math.round((plan.amount * 52) / 12);
  if (plan.interval === "year") return Math.round(plan.amount / 12);
  return plan.amount;
}

async function distinctActiveProviders(since) {
  const ids = await AuditLog.distinct("actorUserId", {
    actorUserId: { $ne: null },
    actorRole: "provider",
    createdAt: { $gte: since },
  });
  return ids.length;
}

// Which features providers actually reach for, counted from the audit trail.
const FEATURE_MATCHERS = [
  { feature: "Video visits", match: (log) => /meeting\.join|addUserCall/i.test(log.action || "") },
  { feature: "Voice visits & uploads", match: (log) => /\/recordings/i.test(log.path || "") },
  { feature: "AI search (Ask)", match: (log) => /^ask\./i.test(log.action || "") },
  { feature: "Clinical note templates", match: (log) => /\/generate$/i.test(log.path || "") },
  { feature: "Medical assistant", match: (log) => /setTranscriptLanguage|assist/i.test(log.action || "") },
  { feature: "Live translation", match: (log) => /translation/i.test(log.action || "") },
  { feature: "Patient invitations", match: (log) => /invitations/i.test(log.path || "") },
  { feature: "Private notes", match: (log) => /private-notes/i.test(log.path || "") },
];

async function featureUsage() {
  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const logs = await AuditLog.find(
    { createdAt: { $gte: since }, status: "success" },
    { action: 1, path: 1 }
  )
    .limit(50000)
    .lean();

  const counts = new Map(FEATURE_MATCHERS.map((row) => [row.feature, 0]));
  for (const log of logs) {
    for (const matcher of FEATURE_MATCHERS) {
      if (matcher.match(log)) {
        counts.set(matcher.feature, counts.get(matcher.feature) + 1);
        break;
      }
    }
  }
  const list = [...counts.entries()]
    .map(([feature, count]) => ({ feature, count }))
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);
  return { list, top: list[0]?.feature || "", windowDays: 90 };
}

export async function getAdminAnalytics() {
  const catalog = getPlanCatalog();
  const { today, week, month } = windowStarts();

  const [
    totalProviders,
    activeProviders,
    totalAdmins,
    totalConsultations,
    totalSoapNotes,
    platformVisits,
    visitsThisMonth,
    subscribers,
    durations,
    patientAttendances,
    countries,
    activeToday,
    activeWeek,
    activeMonth,
  ] = await Promise.all([
    User.countDocuments({ role: "provider" }),
    User.countDocuments({ role: "provider", status: { $ne: "deactivated" } }),
    User.countDocuments({ role: "admin" }),
    MeetingSession.countDocuments({}),
    SoapNote.countDocuments({}),
    AuthSession.countDocuments({}),
    AuthSession.countDocuments({ createdAt: { $gte: month } }),
    User.find({ subscriptionStatus: { $in: ACTIVE_SUBSCRIPTION } })
      .select("subscriptionPlanKey")
      .lean(),
    MeetingSession.aggregate([
      { $match: { startedAt: { $ne: null }, endedAt: { $ne: null } } },
      { $group: { _id: null, ms: { $sum: { $subtract: ["$endedAt", "$startedAt"] } } } },
    ]),
    SessionParticipant.countDocuments({ role: "guest" }),
    AuditLog.distinct("country", { country: { $nin: [null, ""] } }),
    distinctActiveProviders(today),
    distinctActiveProviders(week),
    distinctActiveProviders(month),
  ]);

  const monthlyRevenueCents = subscribers.reduce(
    (sum, user) => sum + monthlyCents(user.subscriptionPlanKey, catalog),
    0
  );
  const totalMinutes = Math.round((durations[0]?.ms || 0) / 60000);

  const features = await featureUsage();
  return {
    featureUsage: features,
    providers: { total: totalProviders, active: activeProviders, admins: totalAdmins },
    // peerIds are per-visit, so this is attendances rather than distinct humans.
    patients: { attendances: patientAttendances },
    consultations: {
      total: totalConsultations,
      totalMinutes,
      averageMinutes: totalConsultations ? Math.round(totalMinutes / totalConsultations) : 0,
    },
    soapNotes: { total: totalSoapNotes },
    revenue: {
      currency: "usd",
      monthlyCents: monthlyRevenueCents,
      annualisedCents: monthlyRevenueCents * 12,
      payingSubscribers: subscribers.length,
    },
    activeProviders: { today: activeToday, week: activeWeek, month: activeMonth },
    countries: { count: countries.length, list: countries.sort() },
    platformVisits: { total: platformVisits, last30Days: visitsThisMonth },
  };
}
