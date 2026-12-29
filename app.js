/* ===========================================================
   Squad Challenge — mobile fitness prep app for friend groups,
   multi-team, multi-goal (not tied to any one trip or vacation)
   =========================================================== */

/* ---------- FIREBASE DATA MODEL (multi-team, phase 2) ---------------------
   All team-owned data lives under teams/{teamId}/... — each team's data is
   fully isolated under its own node.

   teams/{teamId}/
     meta/
       name         — display name of the team/challenge
       destination  — freeform text shown as "До {destination}" on Home
       tripDate     — ISO date string, this team's trip/goal date
       status       — "active" (default/missing) | "completed" — flips to
                       "completed" automatically once the trip date is in
                       the past (see checkGoalClosure/closeActiveGoal)
       closedAt     — ms timestamp of closure, cleared when a new goal starts
       inviteCode   — short code other people use to join this team
       createdAt    — ms timestamp this *cycle* started (reset when a new
                       goal begins, not just when the team was first created)
       migrated     — true once the one-time migration from the old flat
                       root paths has run (see migrateLegacyDataIfNeeded) —
                       brand-new teams are just created with this already true
     members/{login}/
       role         — "owner" | "member" — only "owner" can start a new goal
       joinedAt     — ms timestamp
     history/{cycleId}   — frozen snapshot written once per closed goal:
       name, destination, tripDate, startedAt, closedAt,
       summary/{login} — { name, totalSteps, totalWorkouts, totalWorkoutMinutes,
                          points, bestStreak, maxDaySteps, maxWorkoutMinutes,
                          workoutTypesUsed, maxWorkoutMinutesByType,
                          entryCount } at the
                          moment the goal closed (all-time totals — activities
                          themselves are never reset/archived). Same shape is
                          used by users/{uid}/completedGoals — see below.
     activities/{login}/{entryId}   — { id, date, type: "steps"|"workout",
       steps, workoutType, workoutMinutes, workoutCalories, points,
       note, ts }. `note` is an optional free-text comment the person can
       attach when logging (e.g. "болело колено, бежала медленнее") — null
       when not set, shown under the entry in both the Home history list and
       the feed (see renderHistory/buildFeed+renderFeed). It's just plain
       display text, not read by any achievement/points/streak logic.
       If the account belongs to more than one team, every entry is also
       written as a full independent copy into every OTHER team's own
       activities/{theirLogin}/{entryId} — same id everywhere, so a later
       edit/delete can find and update every copy (see CROSS-TEAM ACTIVITY
       SYNC below / mirrorEntryToOtherTeams / removeEntryFromOtherTeams).
       Each team still just sums whatever is in its own activities node,
       so a mirrored entry counts toward that team's goal exactly like one
       logged there directly — nothing else needed to change.
     comments/{activityId}/{commentId}
     reactions/{activityId}/{emoji}/{login}: ms timestamp (was a bare `true`
       before the notifications bell — every reader only checks truthiness
       or Object.keys(), so this was a safe change)
     profiles/{login}                — name/avatar/dailyGoal overrides
     notifSeen/{login}: ms timestamp — when this person last opened the
       notifications bell in *this* team; a teammate's comment/reaction on
       their own activity, or a teammate logging new activity at all, newer
       than this lights up the yellow dot (see
       hasUnreadNotifications/markNotificationsSeen)
     posts/{postId} — { id, login, name, text, hasPhoto, ts }. Free-form feed
       posts (as opposed to auto-generated "added N steps" activity items).
       Deliberately flat/global per team, not nested under login like
       activities — a social post isn't a personal fitness stat, so there's
       no cross-team mirroring for these. Kept intentionally LIGHT: never
       contains the photo itself, only a flag — see photos/ below for why.
       comments/{postId} and reactions/{postId} reuse the exact same nodes
       and code as activity items (both are always keyed by a generic item
       id, so a post id works there without any special-casing). `login` is
       usually a real teammate, but can also be the synthetic value
       "system" for the auto-posted Monday digest reminder (see
       checkWeeklyDigestPost) — buildFeed/renderFeed treat it like any
       other post, just with no matching USERS entry (falls back to a
       default avatar) and no delete button (login never equals
       currentUser.login).
     lastWeeklyDigestDate — a bare "YYYY-MM-DD" string, the guard field for
       checkWeeklyDigestPost's Firebase transaction: only the first client
       to flip it to today's date (and only on a Monday) goes on to post
       the weekly-digest reminder, so several teammates opening the app
       around the same moment don't each post a duplicate.
     photos/{postId} — { data: "data:image/jpeg;base64,..." } — the actual
       (client-compressed) image bytes for a post, deliberately kept OUT of
       posts/ and never subscribed via .on(): the whole team's posts list is
       already live-synced in full on every app open (same as activities),
       and if photo bytes lived inside that same tree every photo ever
       posted would get re-downloaded by every member on every single app
       open — burns through the free Realtime Database download quota fast
       as history grows. Instead this is read with a one-time .once() call,
       and only when a post's photo actually scrolls into view (see
       loadPostPhoto/photo IntersectionObserver in renderFeed) — so cost
       scales with how much people actually look at, not with total
       history. Fetched photos are also cached in IndexedDB (see
       PHOTO CACHE below) since the Realtime Database Web SDK — unlike its
       iOS/Android/Flutter counterparts — does not persist reads to disk at
       all, so without this a page reload would re-fetch every previously
       viewed photo all over again.

   Global (not team-scoped) — added this phase for real registration:
     users/{uid}/memberships/{teamId}: { login }
       — which teams a Firebase Auth account belongs to (can be more than
         one — see joinAnotherTeam/switchToTeam/leaveTeam), and what its
         per-team "login" key is in each one. `login` only needs to be
         unique *within* a team (see slugifyName/uniqueLoginForTeam), so
         nothing about the existing per-team code needed to change.
     users/{uid}/lastActiveTeamId: teamId
       — which of (possibly several) memberships to open by default; kept
         up to date by activateTeam every time a team is entered/switched to.
     users/{uid}/completedGoals/{cycleId}
       — this account's own permanent copy of every goal it's seen close,
         regardless of which team it happened in or whether this account is
         still a member of that team. Same shape as a teams/{teamId}/history
         entry, plus teamId + myLogin. Populated by
         archiveTeamHistoryToPersonalRecord (kept live while a member) and
         leaveTeam (one last catch-up pass on the way out). "Завершённые
         цели" in Profile renders from this, not from the active team's
         history, so it doesn't change when switching teams. Only covers
         teams no longer actively joined (or whose goal already closed) —
         for teams still actively joined, computeLifetimeStats reads live
         totals instead (see otherTeamsLiveStats/refreshOtherTeamsLiveStats),
         since there's no snapshot yet for an ongoing membership.
         hidden: true — set by hidePersonalGoal() when the person just
         doesn't want to see that card in the list anymore (e.g. a team they
         left). Soft-hide only: renderTripHistory() filters it out, but
         computeLifetimeStats deliberately does NOT check this flag, so
         lifetime steps/streak/points/achievements earned in that goal are
         never affected by hiding it.
     inviteCodes/{code}: teamId
       — short-code lookup used by the "join a team" screen.
     users/{uid}/profile — { name, avatar, avatarGradient, dailyGoal }
       — mirror of whatever this account last saved in ANY team's profiles/
         node (see saveProfile). Used as a seed for teams/{teamId}/profiles/
         {login} when creating/joining a *new* team (see seedTeamProfile),
         so a returning person doesn't start a fresh team with a blank
         name/avatar. If this is still empty/incomplete (e.g. saveProfile
         was never called since this mirror was introduced), seedTeamProfile
         falls back to whatever's currently on screen instead (see
         currentUserFallbackProfile) and backfillAccountProfileUpdates fills
         this node in at the same time, so the gap only ever needs papering
         over once per account.
     recipes/{recipeId} — { name, category, ingredients, calories, protein,
       fat, carbs, comment, authorUid, authorName, createdAt, noMacros }
       — a single shared "cookbook" for the whole app, deliberately NOT
         nested under teams/{teamId}/... — same list regardless of which
         team is active, survives switching/leaving teams entirely (see
         subscribeToRecipes). Keyed by authorUid (the Firebase Auth uid, not
         a per-team login, since logins aren't globally unique) so "Мои
         рецепты" and the edit/delete gate work the same no matter which
         team the author happens to be in when they wrote it. noMacros:
         true means calories/protein/fat/carbs are null (the "Без КБЖУ"
         checkbox was ticked — skips macro validation and rendering).

   `activeTeamId` is now a runtime variable (not a constant): it's set once
   login resolves which team the signed-in person belongs to (see
   resolveActiveTeam), or once they create/join/switch to one.
   --------------------------------------------------------------------- */
let activeTeamId = "turkey-2026"; // default until login resolves the real one
function teamPath(subpath) { return `teams/${activeTeamId}/${subpath}`; }

// ---------- CONFIG ----------
const TRIP_DATE = new Date('2026-08-28T00:00:00');
let activeTripDate = TRIP_DATE; // overwritten from teams/{activeTeamId}/meta/tripDate once known
const DAILY_STEP_GOAL = 8000;
// WHO guideline: 150 min/week of moderate activity, or 75 min/week of vigorous activity,
// or an equivalent combination (vigorous minutes count double toward this target).
const WEEKLY_ACTIVITY_GOAL_MIN = 150;

// Fallback copy of users.json in case fetch fails (e.g. opened via file://)
// No passwords are stored anywhere — Firebase Authentication owns those.
// Vivid colors for the "Команда" trend chart lines — kept separate from each
// person's `color` field (used elsewhere for avatars/etc.) so this chart reads
// clearly. Assigned by *position* in the team roster (not by name), so it
// works for any number/composition of members, not just the original three.
const TEAM_CHART_PALETTE = ["#FF9F40", "#4EA8FF", "#FFD54F", "#B7E14D", "#FF6B9D", "#8B7FFF", "#4EE0C4", "#FF7A59"];
function teamColorFor(login) {
  const idx = USERS.findIndex((u) => u.login === login);
  return TEAM_CHART_PALETTE[(idx >= 0 ? idx : 0) % TEAM_CHART_PALETTE.length];
}

const FALLBACK_USERS = [
  { login: "tanya",  email: "tanya@turkeytrip.app",  name: "Танюшка",     avatar: "face3", color: "#FF7A59", avatarGradient: "sunset" },
  { login: "lilu",   email: "lilu@turkeytrip.app",   name: "Лилу",        avatar: "face2", color: "#2FD9C4", avatarGradient: "mint" },
  { login: "nastya", email: "nastya@turkeytrip.app", name: "Анастасися",  avatar: "face4", color: "#FFC93C", avatarGradient: "gold" }
];

// Avatar keys -> custom PNG sticker (stored in /avatars). Replaces the earlier emoji/SVG-icon avatars.
const AVATAR_ICON_KEYS = ["face1", "face2", "face3", "face4", "face5", "face6", "face7", "face12", "face8", "face9", "face10", "face11", "face13", "face14", "face15"];
function avatarSrc(key) {
  const safe = AVATAR_ICON_KEYS.includes(key) ? key : "face1";
  return `avatars/${safe}.png`;
}

// Selectable avatar background gradients (key -> CSS var defined in style.css)
const AVATAR_GRADIENTS = {
  sunset: "var(--grad-sunset)",
  gold:   "var(--grad-gold)",
  ocean:  "var(--grad-ocean)",
  citrus: "var(--grad-citrus)",
  berry:  "var(--grad-berry)",
  coral:  "var(--grad-coral)",
  mint:   "var(--grad-mint)",
  dusk:   "var(--grad-dusk)",
};
const DEFAULT_AVATAR_GRADIENT = "sunset";
function gradCss(key) {
  return AVATAR_GRADIENTS[key] || AVATAR_GRADIENTS[DEFAULT_AVATAR_GRADIENT];
}

const MOTIVATION_STEPS = [
  "Ещё немного — и сегодняшняя цель ваша! 💪",
  "Каждый шаг приближает вас к результату 👣",
  "Отличный темп, продолжайте! 🚶",
  "Так держать — прогресс уже заметен 😄",
  "Сегодня вы двигаетесь в правильную сторону",
  "Хороший шаг вперёд! 🎯",
  "Дисциплина в действии! 🔥",
  "Прогресс не купишь, зато можно нашагать!"
];

const MOTIVATION_WORKOUT = [
  "Тело говорит спасибо за эту тренировку! 🙌",
  "Ещё одна тренировка — ещё одна причина гордиться собой 💥",
  "Отличная работа над собой ☀️",
  "Каждая тренировка приближает к цели 🎯",
  "Вы сильнее, чем вчера!",
  "Дисциплина строит результат 🏋️",
  "Отличная работа! Заслужили передышку (по желанию 😉)"
];

// Gender-neutral (uses "вы") and not tied to any specific trip/destination —
// the same phrases work for any team's goal, whatever it is.
const MOTIVATION_DAILY = [
  { emoji: "🎯", text: "До цели на один день меньше" },
  { emoji: "✅", text: "Каждый день челленджа имеет значение" },
  { emoji: "💪", text: "Сегодня вы стали сильнее, чем вчера" },
  { emoji: "🔥", text: "Лень сегодня проиграла" },
  { emoji: "🔥", text: "Серия продолжается. Не останавливайтесь" },
  { emoji: "✔️", text: "Еще одна галочка в копилку дисциплины" },
  { emoji: "👣", text: "Каждый шаг приближает к результату" },
  { emoji: "🙏", text: "Ваше будущее «спасибо себе» уже в пути" },
  { emoji: "⏳", text: "Осталось совсем немного" },
  { emoji: "🎯", text: "Цель становится ближе" },
  { emoji: "👍", text: "Сегодня вы сделали правильный выбор" },
  { emoji: "💯", text: "Еще один день без оправданий" },
  { emoji: "🧠", text: "Организм начинает понимать, что происходит" },
  { emoji: "📈", text: "Прогресс любит постоянство" },
  { emoji: "🔁", text: "Главное — не скорость, а регулярность" },
  { emoji: "💪", text: "Каждая тренировка окупится результатом" },
  { emoji: "🏆", text: "Сегодня вы победили себя" },
  { emoji: "📊", text: "Каждый день складывается в результат" },
  { emoji: "🌅", text: "Ещё один день позади — и это плюс" },
  { emoji: "⚡", text: "Сегодня — плюс к энергии" },
  { emoji: "🌤️", text: "Завтра будет легче" },
  { emoji: "✨", text: "Каждое усилие имеет смысл" },
  { emoji: "🌱", text: "Все начинается с одного дня" },
  { emoji: "🔁", text: "И продолжается следующим" },
  { emoji: "🎯", text: "Вы уже в игре" },
  { emoji: "⛓️", text: "Не разрывайте серию" },
  { emoji: "🔒", text: "Ваш прогресс невозможно отменить" },
  { emoji: "🧭", text: "Дисциплина работает лучше мотивации" },
  { emoji: "🌟", text: "Сегодня отличный день стать лучше" },
  { emoji: "🙌", text: "Вы уже сделали больше, чем многие" },
  { emoji: "👏", text: "Продолжайте в том же духе" },
  { emoji: "⏰", text: "Ещё один день — ещё один шаг к цели" },
  { emoji: "🗺️", text: "Еще один день пройден" },
  { emoji: "💫", text: "Сегодняшние усилия станут завтрашней уверенностью" },
  { emoji: "🎯", text: "Каждая отметка приближает цель" },
  { emoji: "🏃", text: "Сегодня вы выбрали движение" },
  { emoji: "🏆", text: "И это уже победа" },
  { emoji: "🏅", text: "Каждый день — маленькая победа" },
  { emoji: "💪", text: "Ваше тело замечает каждую тренировку" },
  { emoji: "⏳", text: "Результат любит терпеливых" },
  { emoji: "💎", text: "Сегодня вы инвестировали в себя" },
  { emoji: "😊", text: "Завтра вы будете рады, что не пропустили" },
  { emoji: "👣", text: "Маленькие шаги приводят далеко" },
  { emoji: "✨", text: "Серия становится все красивее" },
  { emoji: "👏", text: "Отличная работа!" },
  { emoji: "🙌", text: "Вы молодцы" },
  { emoji: "🏁", text: "Не сдавайтесь за шаг до цели" },
  { emoji: "✅", text: "Сегодня было не зря" },
  { emoji: "🧭", text: "Продолжайте — вы на верном пути" },
  { emoji: "😌", text: "Еще одна причина собой гордиться" },
  { emoji: "🔗", text: "Каждый день укрепляет привычку" },
  { emoji: "🌟", text: "Это уже становится образом жизни" },
  { emoji: "⏳", text: "Осталось меньше, чем кажется" },
  { emoji: "▶️", text: "Не останавливайтесь сейчас" },
  { emoji: "💛", text: "Сегодня вы выбрали себя" },
  { emoji: "👍", text: "И это правильный выбор" },
  { emoji: "💪", text: "Каждая тренировка имеет значение" },
  { emoji: "➕", text: "Еще один день — еще один плюс" },
  { emoji: "👏", text: "Так держать!" },
  { emoji: "🏃", text: "Отличный темп" },
  { emoji: "💪", text: "Вы справляетесь" },
  { emoji: "▶️", text: "Главное — не останавливаться" },
  { emoji: "🙌", text: "Все получится" },
  { emoji: "👣", text: "Сегодня вы сделали шаг вперед" },
  { emoji: "➡️", text: "Даже маленький шаг — это движение" },
  { emoji: "🔥", text: "Серия впечатляет" },
  { emoji: "💪", text: "Каждый день делает вас сильнее" },
  { emoji: "⏳", text: "Осталось совсем чуть-чуть" },
  { emoji: "🏆", text: "Сегодня — еще одна победа" },
  { emoji: "🔁", text: "Завтра продолжим" },
  { emoji: "🎯", text: "Вы ближе к цели, чем вчера" },
  { emoji: "🌿", text: "Хороший день для хороших привычек" },
  { emoji: "🏅", text: "Продолжайте собирать победы" },
  { emoji: "✨", text: "Ваша лучшая версия уже совсем рядом" },
  { emoji: "🎉", text: "До завершения цели все ближе!" }
];

const ACHIEVEMENTS = [
  { id: "first_step", emoji: "👣", name: "Первый шаг", desc: "Добавь первую активность",
    check: (c) => c.totals.entryCount >= 1 },
  { id: "streak3", emoji: "🔥", name: "Разгон", desc: "3 дня подряд с активностью",
    check: (c) => c.streak.best >= 3 },
  { id: "streak7", emoji: "🚀", name: "Неделя силы", desc: "7 дней подряд с активностью",
    check: (c) => c.streak.best >= 7 },
  { id: "club10k", emoji: "🏅", name: "Клуб 10 000", desc: "10 000+ шагов за день",
    check: (c) => c.totals.maxDaySteps >= 10000 },
  { id: "marathoner", emoji: "🏋️", name: "Марафонец", desc: "300+ минут тренировок всего",
    check: (c) => c.totals.totalWorkoutMinutes >= 300 },
  { id: "club100k", emoji: "💯", name: "100K клуб", desc: "100 000 шагов с начала челленджа",
    check: (c) => c.totals.totalSteps >= 100000 },
  { id: "team_spirit", emoji: "🤝", name: "Командный дух", desc: "300 000 шагов всей командой",
    check: (c) => c.teamTotals.totalSteps >= 300000 },
  { id: "almost_there", emoji: "🛫", name: "Почти там!", desc: "7 дней до поездки или меньше",
    check: (c) => c.daysLeft <= 7 && c.daysLeft >= 0 },
  { id: "streak14", emoji: "⚡", name: "Две недели без сбоев", desc: "14 дней подряд с активностью",
    check: (c) => c.streak.best >= 14 },
  { id: "streak20", emoji: "💪", name: "20 дней ударного режима", desc: "20 дней подряд с активностью",
    check: (c) => c.streak.best >= 20 },
  { id: "streak30", emoji: "👑", name: "Железный месяц", desc: "30 дней подряд с активностью",
    check: (c) => c.streak.best >= 30 },
  { id: "club20k", emoji: "🚶", name: "20 000 за день", desc: "20 000+ шагов за один день",
    check: (c) => c.totals.maxDaySteps >= 20000 },
  { id: "club500k", emoji: "🌍", name: "Полмиллиона", desc: "500 000 шагов с начала челленджа",
    check: (c) => c.totals.totalSteps >= 500000 },
  { id: "club1m", emoji: "🌟", name: "Клуб миллионеров", desc: "1 000 000 шагов с начала челленджа",
    check: (c) => c.totals.totalSteps >= 1000000 },
  { id: "iron_session", emoji: "💥", name: "Часовой марафон", desc: "Одна тренировка на 60+ минут",
    check: (c) => c.totals.maxWorkoutMinutes >= 60 },
  { id: "ultra_session", emoji: "🦾", name: "Экстремальная тренировка", desc: "Одна тренировка на 120+ минут",
    check: (c) => c.totals.maxWorkoutMinutes >= 120 },
  { id: "workout50", emoji: "🏆", name: "Спортивный режим", desc: "50 тренировок всего",
    check: (c) => c.totals.totalWorkouts >= 50 },
  { id: "workout100", emoji: "🦁", name: "Железная воля", desc: "100 тренировок всего",
    check: (c) => c.totals.totalWorkouts >= 100 },
  { id: "points1000", emoji: "⭐", name: "Тысяча очков", desc: "1000+ очков всего",
    check: (c) => c.totals.points >= 1000 },
  { id: "entries100", emoji: "🗓️", name: "Сто дней в игре", desc: "100 добавленных активностей",
    check: (c) => c.totals.entryCount >= 100 },
  { id: "team_legend", emoji: "🏛️", name: "Легенда команды", desc: "1 000 000 шагов всей командой",
    check: (c) => c.teamTotals.totalSteps >= 1000000 },
  { id: "final_day", emoji: "🏁", name: "Финишная прямая", desc: "1 день до поездки или меньше",
    check: (c) => c.daysLeft <= 1 && c.daysLeft >= 0 }
];

// One medal per workout type (keys must match WORKOUT_POINT_RATES/WORKOUT_INTENSITY/#workoutType
// option values below) — unlocked the first time that type is ever logged, anywhere. Kept as a
// separate literal instead of generated from WORKOUT_POINT_RATES so achievement ids stay stable
// ASCII strings (workoutTypesUsed itself is keyed by the Cyrillic label, see computeTotals).
const WORKOUT_TYPE_BADGES = [
  { type: "Кардио", id: "wt_cardio", emoji: "🏃", name: "Кардио-старт" },
  { type: "Плавание", id: "wt_swim", emoji: "🏊", name: "Заплыв" },
  { type: "Велосипед", id: "wt_cycling", emoji: "🚴", name: "На колёсах" },
  { type: "Силовая", id: "wt_strength", emoji: "🏋️", name: "Силовой старт" },
  { type: "Танцы", id: "wt_dance", emoji: "💃", name: "Танцпол" },
  { type: "Прогулка", id: "wt_walk", emoji: "🚶", name: "На свежем воздухе" },
  { type: "Йога", id: "wt_yoga", emoji: "🧘", name: "Дзен" }
];
WORKOUT_TYPE_BADGES.forEach((b) => {
  ACHIEVEMENTS.push({
    id: b.id, emoji: b.emoji, name: b.name, desc: `Добавь тренировку типа «${b.type}»`,
    check: (c) => !!(c.workoutTypesUsed && c.workoutTypesUsed[b.type])
  });
});
ACHIEVEMENTS.push({
  id: "wt_collector", emoji: "🎖️", name: "Коллекционер видов спорта", desc: "Попробуй все виды тренировок хотя бы раз",
  check: (c) => WORKOUT_TYPE_BADGES.every((b) => c.workoutTypesUsed && c.workoutTypesUsed[b.type])
});
ACHIEVEMENTS.push({
  id: "swim_power", emoji: "🌊", name: "Самый мощный заплыв", desc: "Одна тренировка плавания на 45+ минут",
  check: (c) => (c.maxWorkoutMinutesByType && c.maxWorkoutMinutesByType["Плавание"] || 0) >= 45
});

// ---------- STATE ----------
let USERS = [];
let currentUser = null;
let pendingAuth = null; // { uid, email, displayName } while waiting on the create/join-team screen
let authMode = "login"; // "login" | "register" — which tab is active on the login screen
let tripModalMode = "edit"; // "edit" | "new" — which flow opened editTripModal (see wireEvents)
let teamGateMode = "login"; // "login" | "addTeam" — whether #teamGateBackBtn should log out or just return to the app
let activeTeamMeta = {}; // { name, destination, tripDate, status, inviteCode, ... } for the active team
let teamHistory = {}; // cycleId -> frozen summary of a closed goal, for the CURRENTLY ACTIVE team only
let personalGoals = {}; // cycleId -> same shape, but this account's own copy across every team it's ever been in (see archiveTeamHistoryToPersonalRecord) — this is what "Завершённые цели" in Profile actually renders from, so it survives leaving/switching teams
let closingGoal = false; // guards against double-writing a history entry from the same client
let activities = {}; // login -> { entryId: {id, date, type, steps?, workoutType?, workoutMinutes?, points, ts} }
let comments = {}; // activityId -> { commentId: {login, name, text, ts} }
let reactions = {}; // activityId -> { emoji: { login: true } }
let profiles = {}; // login -> { name?, avatar?, dailyGoal? } — user-editable overrides
let posts = {}; // postId -> {id, login, name, text, hasPhoto, ts} — free-form feed posts, live-synced but NEVER holds photo bytes (see photos/ doc comment up top)
let photoCache = {}; // postId -> data URL, in-memory session cache backed by IndexedDB (see openPhotoDB) — avoids re-fetching a photo already loaded once on this device
let selectedPostPhoto = null; // data URL of the photo attached to the in-progress post, cleared after publishing/cancelling
let photoObserver = null; // single shared IntersectionObserver instance for lazy-loading post photos in the feed (see wirePhotoObserver)
const FEED_PAGE_SIZE = 40; // how many feed items renderFeed shows at once, and how many more "Загрузить ещё" reveals per click
let feedVisibleCount = FEED_PAGE_SIZE; // grows as the person clicks "Загрузить ещё" (see #feedLoadMoreBtn); persists for the session, not reset per render
let weekChartInstance = null;
let teamChartInstance = null;
let toastTimer = null;
let editingEntryId = null;
let currentTab = "home";
let currentTheme = "dark"; // "dark" | "light" — device display preference, not account data (see applyTheme)
let useCloud = false;
let db = null;
let chartMetric = "workouts"; // home chart: steps already shown by the ring above, so default to workouts
let chartPeriod = "day";
let teamChartMetric = "steps";
let teamChartPeriod = "day";
let notifSeenAt = 0; // ms timestamp — comments/reactions on my own activity older than this don't light up the bell
let notifSeenListenerLogin = null; // which login's notifSeen node is currently listened to, for detachTeamListeners
let otherTeamsLiveStats = {}; // teamId -> summarizeActivityEntries() result, for every OTHER team this account is still an active member of (see refreshOtherTeamsLiveStats) — feeds computeLifetimeStats/computeAchievements so they don't drop back to zero just because a different team happens to be open right now
let recipes = {}; // recipeId -> recipe — GLOBAL, not team-scoped (see subscribeToRecipes); same for every team/account
let recipeSearchQuery = "";
let recipeCategoryFilter = "all"; // "all" | "breakfast" | "lunch" | "dinner" — Журнал tab filter
let recipeMineOnly = false; // "Мои рецепты" chip on the journal
let recipeFormCategory = "breakfast"; // selected category inside the create/edit form
let editingRecipeId = null; // set while the form modal is editing an existing recipe, null while creating a new one
let viewingRecipeId = null; // which recipe the detail modal is currently showing

// ---------- UTIL ----------
const $ = (sel) => document.querySelector(sel);
const pad = (n) => String(n).padStart(2, "0");
// Standard Russian plural-form picker (1 ингредиент / 2 ингредиента / 5 ингредиентов).
function pluralRu(n, one, few, many) {
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

function formatDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
function getTodayStr() {
  return new Date(Date.now() + pauseUtcOffset * 60000).toISOString().slice(0, 10);
}
function getLastNDates(n) {
  const out = [];
  const today = startOfDay(new Date());
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    out.push(formatDate(d));
  }
  return out;
}
// Calendar-week (ISO, Monday-anchored) dates, Monday through Sunday, for the
// full week immediately BEFORE the one containing `d` — used only by the
// Итоги недели digest (see renderWeeklyDigest). Deliberately the *previous*
// completed week, not the one still in progress: on a Tuesday the current
// week has only had one day to accumulate data, so "недавно прошедшая
// неделя" (the week that just fully ended) is what's actually meaningful to
// show. This is also why the digest is posted to the feed every Monday —
// that's the first day the previous week is fully closed out. Not a rolling
// trailing-7-days window like getLastNDates/weekOverWeekTotals (those stay
// rolling — they drive the "% vs last week" trend badges elsewhere, which
// are intentionally always-7-days-back, not calendar-aligned).
function getLastFullWeekDates(d) {
  const day = d.getDay(); // 0 = Sunday ... 6 = Saturday
  const diffToMonday = day === 0 ? -6 : 1 - day;
  const thisMonday = startOfDay(new Date(d));
  thisMonday.setDate(thisMonday.getDate() + diffToMonday);
  const lastMonday = new Date(thisMonday);
  lastMonday.setDate(lastMonday.getDate() - 7);
  const out = [];
  for (let i = 0; i < 7; i++) {
    const x = new Date(lastMonday);
    x.setDate(x.getDate() + i);
    out.push(formatDate(x));
  }
  return out;
}
function dayLabel(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  return d.toLocaleDateString("ru-RU", { weekday: "short" }).replace(".", "");
}
function computeDaysLeft() {
  const today = startOfDay(new Date());
  const trip = startOfDay(activeTripDate);
  return Math.ceil((trip - today) / 86400000);
}
function pointsForSteps(steps) { return Math.round(steps / 100); }
// Points per minute by workout type, roughly proportional to intensity (MET).
const WORKOUT_POINT_RATES = {
  "Кардио": 3,
  "Плавание": 3,
  "Велосипед": 3,
  "Силовая": 2.5,
  "Танцы": 2,
  "Прогулка": 1.5,
  "Йога": 1.5
};
function pointsForWorkout(min, type) {
  const rate = WORKOUT_POINT_RATES[type] ?? 2;
  return Math.round(min * rate);
}

// Classifies each workout type as WHO-style "moderate" or "vigorous" intensity,
// used to turn logged minutes into WHO-equivalent weekly activity minutes.
const WORKOUT_INTENSITY = {
  "Кардио": "vigorous",
  "Плавание": "vigorous",
  "Велосипед": "vigorous",
  "Силовая": "moderate",
  "Танцы": "moderate",
  "Прогулка": "moderate",
  "Йога": "moderate"
};
// Monday of the week containing d (WHO's 150/75-min targets are weekly).
function startOfWeek(d) {
  const x = startOfDay(d);
  const day = x.getDay(); // 0 = Sunday .. 6 = Saturday
  const diff = day === 0 ? -6 : 1 - day;
  x.setDate(x.getDate() + diff);
  return x;
}
// Sums this week's (Mon -> today) workout minutes into WHO-equivalent moderate minutes:
// vigorous-intensity minutes count double, matching the WHO "150 moderate OR 75 vigorous
// OR an equivalent combination" guideline.
function weeklyActivityMinutes(login) {
  const agg = dailyAggregates(login);
  const monday = startOfWeek(new Date());
  const today = startOfDay(new Date());
  let total = 0;
  for (let d = new Date(monday); d <= today; d.setDate(d.getDate() + 1)) {
    const day = agg[formatDate(d)];
    if (!day || !day.workouts) continue;
    day.workouts.forEach((w) => {
      const intensity = WORKOUT_INTENSITY[w.type] || "moderate";
      total += intensity === "vigorous" ? w.minutes * 2 : w.minutes;
    });
  }
  return total;
}
function randomId() { return Date.now() + "-" + Math.random().toString(36).slice(2, 8); }
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function nf(n) { return Number(n || 0).toLocaleString("ru-RU"); }
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
function relativeTime(ts) {
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 1) return "только что";
  if (diffMin < 60) return `${diffMin} мин назад`;
  const hrs = Math.floor(diffMin / 60);
  if (hrs < 24) return `${hrs} ч назад`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return "вчера";
  if (days < 7) return `${days} дн назад`;
  return `${Math.floor(days / 7)} нед назад`;
}

// ---------- DATA LOADING ----------
async function loadUsersData() {
  try {
    const res = await fetch("users.json", { cache: "no-store" });
    if (!res.ok) throw new Error("bad response");
    const data = await res.json();
    USERS = Array.isArray(data) && data.length ? data : FALLBACK_USERS;
  } catch (e) {
    USERS = FALLBACK_USERS;
  }
}

// One-time migration: moves data that was previously stored at the old flat
// root paths (activities/, comments/, reactions/, profiles/) into
// teams/turkey-2026/... (the original team), and makes sure its meta/
// members nodes exist. Safe to call for any team — it checks meta/migrated
// first and does nothing once that's set (brand-new teams are created with
// it already true). Runs before the live listeners in subscribeToActiveTeam()
// attach, so nobody reads a half-migrated team node.
async function migrateLegacyDataIfNeeded() {
  const migratedSnap = await db.ref(teamPath("meta/migrated")).once("value");
  if (migratedSnap.val()) {
    await backfillLegacyTeamFields();
    return;
  }

  const [actSnap, comSnap, reactSnap, profSnap] = await Promise.all([
    db.ref("activities").once("value"),
    db.ref("comments").once("value"),
    db.ref("reactions").once("value"),
    db.ref("profiles").once("value")
  ]);

  const updates = {};
  if (actSnap.exists()) updates[teamPath("activities")] = actSnap.val();
  if (comSnap.exists()) updates[teamPath("comments")] = comSnap.val();
  if (reactSnap.exists()) updates[teamPath("reactions")] = reactSnap.val();
  if (profSnap.exists()) updates[teamPath("profiles")] = profSnap.val();

  const inviteCode = randomCode(6);
  updates[teamPath("meta/name")] = "Turkey Challenge";
  updates[teamPath("meta/destination")] = "Турции";
  updates[teamPath("meta/tripDate")] = TRIP_DATE.toISOString();
  updates[teamPath("meta/status")] = "active";
  updates[teamPath("meta/inviteCode")] = inviteCode;
  updates[teamPath("meta/createdAt")] = Date.now();
  updates[teamPath("meta/migrated")] = true;
  updates[`inviteCodes/${inviteCode}`] = "turkey-2026";
  // lilu is the designated team owner (only she can edit the trip/start a new
  // goal); the other original members carry over as regular team members.
  USERS.forEach((u) => {
    updates[teamPath(`members/${u.login}`)] = { role: u.login === "lilu" ? "owner" : "member", joinedAt: Date.now() };
  });

  await db.ref().update(updates);
}

// Covers a team whose meta/migrated was already set to true by an earlier
// version of migrateLegacyDataIfNeeded — one that ran before destination/
// status/inviteCode/member-roles existed as concepts, so it left that team
// meta half-filled (e.g. just name/tripDate/createdAt/migrated, nothing
// else). Safe to call every time: only fills in fields that are still
// missing, never touches anything already set, so it can't clobber a
// destination or role someone has since changed by hand.
async function backfillLegacyTeamFields() {
  const [metaSnap, membersSnap] = await Promise.all([
    db.ref(teamPath("meta")).once("value"),
    db.ref(teamPath("members")).once("value")
  ]);
  const meta = metaSnap.val() || {};
  const members = membersSnap.val() || {};
  const updates = {};

  if (!meta.status) updates[teamPath("meta/status")] = "active";
  if (!meta.destination) updates[teamPath("meta/destination")] = "Турции";
  if (!meta.inviteCode) {
    const inviteCode = randomCode(6);
    updates[teamPath("meta/inviteCode")] = inviteCode;
    updates[`inviteCodes/${inviteCode}`] = activeTeamId;
  }
  // lilu is the designated owner from the original 3; anyone else without a
  // role yet (shouldn't normally happen for this team) becomes a member.
  Object.entries(members).forEach(([login, m]) => {
    if (m && m.role) return;
    updates[teamPath(`members/${login}/role`)] = login === "lilu" ? "owner" : "member";
  });

  if (Object.keys(updates).length) await db.ref().update(updates);
}

// ---------- TEAMS: create / join / resolve ----------
function randomCode(len) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I — avoids mix-ups when typed by hand
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

const CYRILLIC_TO_LATIN = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i",
  й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t",
  у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "",
  э: "e", ю: "yu", я: "ya"
};
// Turns a chosen display name into a short, key-safe "login" — this only
// needs to be unique *within one team* (that's the only scope it's used at:
// teams/{teamId}/members/{login}, .../activities/{login}/...), so a simple
// transliterated slug plus a numeric suffix on collision is enough.
function slugifyName(name) {
  const lower = String(name || "").trim().toLowerCase();
  const translit = lower.split("").map((ch) => (ch in CYRILLIC_TO_LATIN ? CYRILLIC_TO_LATIN[ch] : ch)).join("");
  const slug = translit.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "friend";
}
async function uniqueLoginForTeam(teamId, name) {
  const base = slugifyName(name);
  const snap = await db.ref(`teams/${teamId}/members`).once("value");
  const existing = snap.val() || {};
  if (!existing[base]) return base;
  let i = 2;
  while (existing[`${base}-${i}`]) i += 1;
  return `${base}-${i}`;
}

// Builds the initial profiles/{login} value for a person joining/creating a
// team: starts from whatever they've already saved at the account level
// (users/{uid}/profile — avatar, gradient, daily goal, name), so a returning
// person's next team doesn't start them off blank, but still lets the name
// typed/carried into *this* join/create action win if there's one to use.
// fallbackProfile is whatever profile they're CURRENTLY showing (their old
// team's own profiles/{login}, via currentUser at the call site) — used to
// fill in avatar/gradient/dailyGoal when users/{uid}/profile is still empty
// or incomplete, which happens for anyone who joined a second team before
// ever explicitly re-saving their profile through "Изменить профиль" after
// that account-level mirror was introduced. Without this fallback their
// avatar/gradient would silently reset to the app default in the new team.
function seedTeamProfile(accountProfile, displayName, fallbackProfile) {
  const merged = { name: "Без имени", avatar: "face1", avatarGradient: DEFAULT_AVATAR_GRADIENT, dailyGoal: DAILY_STEP_GOAL };
  for (const source of [fallbackProfile, accountProfile]) {
    for (const [key, value] of Object.entries(source || {})) {
      if (value !== undefined && value !== null && value !== "") merged[key] = value;
    }
  }
  return { ...merged, name: displayName || merged.name };
}

// Whatever profile is on screen right now (the team someone's switching
// AWAY from, if any) — the fallback source seedTeamProfile falls back to
// when users/{uid}/profile is still empty/incomplete. null for a genuinely
// first-ever team, where there's nothing to inherit anyway.
function currentUserFallbackProfile() {
  if (!currentUser) return null;
  return { name: currentUser.name, avatar: currentUser.avatar, avatarGradient: currentUser.avatarGradient, dailyGoal: currentUser.dailyGoal };
}

// If users/{uid}/profile was missing avatar/gradient/dailyGoal (the gap
// seedTeamProfile's fallback just papered over), backfill it from what we
// just seeded so the NEXT team join doesn't need the fallback again. Only
// fills in what's missing — never overwrites anything already saved there.
function backfillAccountProfileUpdates(uid, accountProfile, seededProfile) {
  const updates = {};
  for (const key of ["name", "avatar", "avatarGradient", "dailyGoal"]) {
    const existing = accountProfile && accountProfile[key];
    if (existing === undefined || existing === null || existing === "") {
      updates[`users/${uid}/profile/${key}`] = seededProfile[key];
    }
  }
  return updates;
}

// Creates a brand-new team, makes uid its first member/owner, and returns
// { teamId, login }. tripDateStr is a plain "YYYY-MM-DD" from a date input.
async function createTeam(uid, teamName, tripDateStr, displayName, destination) {
  const teamId = `${slugifyName(teamName)}-${randomCode(4).toLowerCase()}`;
  const login = await uniqueLoginForTeam(teamId, displayName);
  const inviteCode = randomCode(6);
  const accountProfile = (await db.ref(`users/${uid}/profile`).once("value")).val();
  const seededProfile = seedTeamProfile(accountProfile, displayName, currentUserFallbackProfile());
  const updates = { ...backfillAccountProfileUpdates(uid, accountProfile, seededProfile) };
  updates[`teams/${teamId}/meta`] = {
    name: teamName,
    destination: destination || "цели",
    tripDate: tripDateStr,
    status: "active",
    inviteCode,
    createdAt: Date.now(),
    migrated: true // brand-new team — nothing legacy to migrate
  };
  updates[`teams/${teamId}/members/${login}`] = { role: "owner", joinedAt: Date.now() };
  updates[`teams/${teamId}/profiles/${login}`] = { ...seededProfile, accountUid: uid };
  updates[`inviteCodes/${inviteCode}`] = teamId;
  updates[`users/${uid}/memberships/${teamId}`] = { login };
  await db.ref().update(updates);
  return { teamId, login };
}

// Joins an existing team via its invite code. Returns { teamId, login }, or
// { error } if the code doesn't resolve to a team.
async function joinTeamByCode(uid, codeRaw, displayName) {
  const code = codeRaw.trim().toUpperCase();
  const teamIdSnap = await db.ref(`inviteCodes/${code}`).once("value");
  const teamId = teamIdSnap.val();
  if (!teamId) return { error: "Такой код не найден. Проверьте и попробуйте ещё раз." };
  const login = await uniqueLoginForTeam(teamId, displayName);
  const accountProfile = (await db.ref(`users/${uid}/profile`).once("value")).val();
  const seededProfile = seedTeamProfile(accountProfile, displayName, currentUserFallbackProfile());
  const updates = { ...backfillAccountProfileUpdates(uid, accountProfile, seededProfile) };
  updates[`teams/${teamId}/members/${login}`] = { role: "member", joinedAt: Date.now() };
  updates[`teams/${teamId}/profiles/${login}`] = { ...seededProfile, accountUid: uid };
  updates[`users/${uid}/memberships/${teamId}`] = { login };
  await db.ref().update(updates);
  return { teamId, login };
}

// If this Firebase Auth email matches one of the original 3 friends the app
// launched with, link this uid to the legacy team automatically — no
// signup/create-team flow needed for the people it already worked for.
// Runs the phase-1 migration first (it's a no-op once already done) so this
// works correctly even on the very first login after deploying this update,
// before teams/turkey-2026/members has ever been populated.
async function linkLegacyAccountIfMatches(uid, email) {
  const legacy = FALLBACK_USERS.find((u) => u.email && u.email.toLowerCase() === String(email || "").toLowerCase());
  if (!legacy) return null;
  const teamId = "turkey-2026";
  const savedActiveTeamId = activeTeamId;
  activeTeamId = teamId; // teamPath() inside the migration must resolve to the legacy team
  await migrateLegacyDataIfNeeded();
  activeTeamId = savedActiveTeamId;
  const memberSnap = await db.ref(`teams/${teamId}/members/${legacy.login}`).once("value");
  if (!memberSnap.exists()) return null;
  await db.ref(`users/${uid}/memberships/${teamId}`).set({ login: legacy.login });
  return { teamId, login: legacy.login };
}

// Figures out which team a signed-in uid should land in. A person can now
// belong to more than one team (see joinAnotherTeam flow) — which one comes
// up is whichever teamId is saved at users/{uid}/lastActiveTeamId (kept in
// sync by activateTeam every time a team is entered/switched to). Falls back
// to "first membership found" if that field is missing or points at a team
// they're no longer in. Returns null if they have no team yet at all (brand
// new person who hasn't created or joined one).
async function resolveActiveTeam(uid, email) {
  const snap = await db.ref(`users/${uid}/memberships`).once("value");
  let memberships = snap.val() || {};
  if (Object.keys(memberships).length === 0) {
    const linked = await linkLegacyAccountIfMatches(uid, email);
    if (linked) memberships = { [linked.teamId]: { login: linked.login } };
  }
  const teamIds = Object.keys(memberships);
  if (teamIds.length === 0) return null;
  const lastSnap = await db.ref(`users/${uid}/lastActiveTeamId`).once("value");
  const last = lastSnap.val();
  const teamId = (last && memberships[last]) ? last : teamIds[0];
  return { teamId, login: memberships[teamId].login };
}

// Loads the member roster for a team into USERS. The original 3 keep their
// existing cosmetics (color/avatar/gradient defaults) from FALLBACK_USERS;
// brand-new members get sensible defaults, editable any time in Профиль.
// Real per-team display names come from profiles/{login}.name via the
// existing applyProfileOverrides(), same as before.
async function loadTeamMembers(teamId) {
  const snap = await db.ref(`teams/${teamId}/members`).once("value");
  const members = snap.val() || {};
  const logins = Object.keys(members);
  USERS = logins.map((login, i) => {
    const role = (members[login] && members[login].role) || "member";
    const legacy = FALLBACK_USERS.find((u) => u.login === login);
    if (legacy) return { ...legacy, role };
    return {
      login,
      email: null,
      name: login,
      avatar: "face1",
      color: TEAM_CHART_PALETTE[i % TEAM_CHART_PALETTE.length],
      avatarGradient: DEFAULT_AVATAR_GRADIENT,
      role
    };
  });
}

// Cloud (Firebase) sync with automatic fallback to local-only storage
// if firebase-config.js hasn't been filled in yet.
// Sets up the Firebase app connection itself — no team-specific reads here,
// since which team to read isn't known until login resolves it (see
// enterTeam/activateTeam). In local (non-cloud) demo mode there's only ever
// the one legacy team, so it's safe to load that right away.
function initFirebaseApp() {
  try {
    if (
      typeof firebaseConfig !== "undefined" &&
      firebaseConfig &&
      firebaseConfig.apiKey &&
      !String(firebaseConfig.apiKey).includes("ВАШ") &&
      typeof firebase !== "undefined"
    ) {
      firebase.initializeApp(firebaseConfig);
      db = firebase.database();
      useCloud = true;
    }
  } catch (e) {
    console.warn("Firebase недоступен, работаем в локальном режиме:", e);
    useCloud = false;
  }

  if (!useCloud) {
    applyProfileOverrides(); // make sure every user has a dailyGoal right away
    loadLocalFallback();
  }
}

// Attaches the live listeners for the now-known activeTeamId, and pulls in
// that team's trip date. Called once per login/team-switch — see
// activateTeam — never at boot.
async function subscribeToActiveTeam() {
  await migrateLegacyDataIfNeeded(); // no-op for any team except the original one
  applyProfileOverrides();

  db.ref(teamPath("activities")).on("value", (snap) => {
    activities = snap.val() || {};
    pauseActivitiesLoaded = true;
    if (!activityWritesPending && currentUser && hasActivityOn(currentUser.login, getTodayStr())) refundPauseForActivity(getTodayStr());
    ensureUserBuckets();
    rerenderCurrentTab();
  });
  db.ref(teamPath("comments")).on("value", (snap) => {
    comments = snap.val() || {};
    rerenderCurrentTab();
  });
  db.ref(teamPath("reactions")).on("value", (snap) => {
    reactions = snap.val() || {};
    rerenderCurrentTab();
  });
  // Deliberately just the lightweight posts/ node — photos/ is never
  // subscribed like this, see the doc comment up top for why.
  db.ref(teamPath("posts")).on("value", (snap) => {
    posts = snap.val() || {};
    rerenderCurrentTab();
  });
  db.ref(teamPath("profiles")).on("value", (snap) => {
    profiles = snap.val() || {};
    syncPauseSubscriptions();
    applyProfileOverrides();
    rerenderCurrentTab();
  });
  // Keeps USERS live as people join/leave the team — without this, a
  // teammate who joins later wouldn't show up for anyone already in the app
  // until they reloaded.
  db.ref(teamPath("members")).on("value", () => {
    loadTeamMembers(activeTeamId).then(() => {
      applyProfileOverrides();
      if (currentUser) currentUser = USERS.find((u) => u.login === currentUser.login) || currentUser;
      rerenderCurrentTab();
    });
  });

  db.ref(teamPath("history")).on("value", (snap) => {
    teamHistory = snap.val() || {};
    archiveTeamHistoryToPersonalRecord();
    rerenderCurrentTab();
  });

  // My own "last seen notifications" marker for this team — live-synced so
  // tapping the bell on one device also clears the badge if the same
  // account happens to be open elsewhere.
  notifSeenListenerLogin = currentUser.login;
  db.ref(teamPath(`notifSeen/${currentUser.login}`)).on("value", (snap) => {
    notifSeenAt = snap.val() || 0;
    updateNotifBadge();
  });

  const metaSnap = await db.ref(teamPath("meta")).once("value");
  activeTeamMeta = metaSnap.val() || {};
  activeTripDate = activeTeamMeta.tripDate ? new Date(activeTeamMeta.tripDate) : TRIP_DATE;
  checkGoalClosure();
  checkWeeklyDigestPost();

  db.ref(teamPath("meta")).on("value", (snap) => {
    activeTeamMeta = snap.val() || {};
    activeTripDate = activeTeamMeta.tripDate ? new Date(activeTeamMeta.tripDate) : TRIP_DATE;
    checkGoalClosure();
    rerenderCurrentTab();
  });
}

function ensureUserBuckets() {
  USERS.forEach((u) => {
    if (!activities[u.login]) activities[u.login] = {};
  });
}

// Merges saved name/avatar/dailyGoal overrides onto the in-memory USERS
// objects, so every other render just reads user.name/.avatar/.dailyGoal
// like normal — no extra lookup needed anywhere else in the app.
function applyProfileOverrides() {
  USERS.forEach((u) => {
    const o = profiles[u.login];
    if (o) {
      if (o.name) u.name = o.name;
      if (o.nickname) u.nickname = o.nickname;
      if (o.avatar) u.avatar = o.avatar;
      if (o.avatarGradient) u.avatarGradient = o.avatarGradient;
      u.dailyGoal = o.dailyGoal || DAILY_STEP_GOAL;
    } else {
      u.dailyGoal = u.dailyGoal || DAILY_STEP_GOAL;
    }
    u.avatarGradient = u.avatarGradient || DEFAULT_AVATAR_GRADIENT;
  });
}

function loadLocalFallback() {
  try { activities = JSON.parse(localStorage.getItem("tc_activities") || "{}"); } catch (e) { activities = {}; }
  try { comments = JSON.parse(localStorage.getItem("tc_comments") || "{}"); } catch (e) { comments = {}; }
  try { reactions = JSON.parse(localStorage.getItem("tc_reactions") || "{}"); } catch (e) { reactions = {}; }
  try { profiles = JSON.parse(localStorage.getItem("tc_profiles") || "{}"); } catch (e) { profiles = {}; }
  // Local demo mode has no multi-device download-quota concern, so posts
  // just carry their photo inline (photoData) instead of the cloud path's
  // split posts/+photos/ — see addPost.
  try { posts = JSON.parse(localStorage.getItem("tc_posts") || "{}"); } catch (e) { posts = {}; }
  try { activeTeamMeta = JSON.parse(localStorage.getItem("tc_teamMeta") || "{}"); } catch (e) { activeTeamMeta = {}; }
  // Recipes aren't team-scoped even in local demo mode — one shared bucket.
  try { recipes = JSON.parse(localStorage.getItem("tc_recipes") || "{}"); } catch (e) { recipes = {}; }
  if (activeTeamMeta.tripDate) activeTripDate = new Date(activeTeamMeta.tripDate);
  ensureUserBuckets();
  applyProfileOverrides();
}

// Only used in local (non-cloud) fallback mode — cloud writes persist per-call.
function persistLocal() {
  if (useCloud) return;
  localStorage.setItem("tc_activities", JSON.stringify(activities));
  localStorage.setItem("tc_comments", JSON.stringify(comments));
  localStorage.setItem("tc_reactions", JSON.stringify(reactions));
  localStorage.setItem("tc_profiles", JSON.stringify(profiles));
  localStorage.setItem("tc_teamMeta", JSON.stringify(activeTeamMeta));
  localStorage.setItem("tc_recipes", JSON.stringify(recipes));
  localStorage.setItem("tc_posts", JSON.stringify(posts));
}

function saveProfile(login, patch) {
  if (!profiles[login]) profiles[login] = {};
  Object.assign(profiles[login], patch);
  applyProfileOverrides();
  if (useCloud) {
    db.ref(teamPath(`profiles/${login}`)).update(patch);
    // Also mirror onto the account itself (users/{uid}/profile), not just
    // this one team's roster — so name/avatar/gradient/daily goal follow the
    // person into whatever team they create or join next, instead of every
    // new team starting them off blank again. Only when editing your own
    // profile (the only case saveProfile is actually called with today).
    if (currentUser && login === currentUser.login && firebase.auth().currentUser) {
      db.ref(`users/${firebase.auth().currentUser.uid}/profile`).update(patch);
    }
  } else {
    persistLocal();
  }
}

// Lets any team member fix a typo'd trip name/date after team creation.
// Updates the in-memory meta immediately for instant UI feedback; in cloud
// mode the live meta listener (see subscribeToActiveTeam) will also receive
// the same values shortly after and re-render, which is harmless/idempotent.
async function saveTripMeta(patch) {
  const { tripDate, createdAt, status } = activeTeamMeta;
  if (useCloud) {
    const result = await db.ref(teamPath("meta")).transaction(meta => {
      if (!meta || meta.tripDate !== tripDate || meta.createdAt !== createdAt || meta.status !== status) return;
      return { ...meta, ...patch };
    }, undefined, false);
    return result.committed;
  }
  Object.assign(activeTeamMeta, patch);
  activeTripDate = new Date(patch.tripDate);
  persistLocal();
  return true;
}

function rerenderCurrentTab() {
  if (!currentUser) return;
  updateNotifBadge(); // the bell lives on the home tab, but data can change while viewing any tab
  if (currentTab === "home") renderHome();
  else if (currentTab === "feed") renderFeed();
  else if (currentTab === "team") renderTeam();
  else if (currentTab === "recipes") renderRecipes();
  else if (currentTab === "profile") renderProfile();
}

// ---------- COMPUTATIONS ----------
function dailyAggregates(login) {
  const map = {};
  Object.values(activities[login] || {}).forEach((e) => {
    if (!map[e.date]) map[e.date] = { steps: 0, workoutMinutes: 0, points: 0, workouts: [] };
    if (e.type === "steps") map[e.date].steps += e.steps;
    if (e.type === "workout") {
      map[e.date].workoutMinutes += e.workoutMinutes;
      map[e.date].workouts.push({ type: e.workoutType, minutes: e.workoutMinutes });
    }
    map[e.date].points += e.points || 0;
  });
  return map;
}

// Builds chart-ready {labels, values} buckets for a metric ("steps" | "workouts" | "points")
// over a period granularity ("day" -> last 7 days, "week" -> last 8 weeks, "month" -> last 6 months).
function buildBuckets(login, period, metric) {
  const agg = dailyAggregates(login);
  const metricKey = metric === "steps" ? "steps" : metric === "workouts" ? "workoutMinutes" : "points";

  if (period === "week") {
    const labels = [], values = [];
    const today = startOfDay(new Date());
    for (let w = 7; w >= 0; w--) {
      const end = new Date(today);
      end.setDate(end.getDate() - w * 7);
      const start = new Date(end);
      start.setDate(start.getDate() - 6);
      let sum = 0;
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const ds = formatDate(d);
        if (agg[ds]) sum += agg[ds][metricKey];
      }
      labels.push(`${pad(start.getDate())}.${pad(start.getMonth() + 1)}–${pad(end.getDate())}.${pad(end.getMonth() + 1)}`);
      values.push(sum);
    }
    return { labels, values };
  }

  if (period === "month") {
    const labels = [], values = [];
    const today = new Date();
    for (let m = 5; m >= 0; m--) {
      const d = new Date(today.getFullYear(), today.getMonth() - m, 1);
      let sum = 0;
      Object.keys(agg).forEach((ds) => {
        const dd = new Date(ds + "T00:00:00");
        if (dd.getFullYear() === d.getFullYear() && dd.getMonth() === d.getMonth()) sum += agg[ds][metricKey];
      });
      labels.push(d.toLocaleDateString("ru-RU", { month: "short" }).replace(".", ""));
      values.push(sum);
    }
    return { labels, values };
  }

  // day (default): last 7 individual days
  const dates = getLastNDates(7);
  return {
    labels: dates.map(dayLabel),
    values: dates.map((d) => (agg[d] ? agg[d][metricKey] : 0))
  };
}

function metricLabel(metric) {
  if (metric === "steps") return "Шаги";
  if (metric === "workouts") return "Минуты тренировок";
  return "Очки";
}

function computeTotals(login) {
  const list = Object.values(activities[login] || {});
  const agg = dailyAggregates(login);
  let totalSteps = 0, totalWorkouts = 0, totalWorkoutMinutes = 0, points = 0, maxDaySteps = 0, maxWorkoutMinutes = 0;
  const workoutTypesUsed = {}; // workoutType -> true, for the "попробуй каждый вид тренировок" badges
  const maxWorkoutMinutesByType = {}; // workoutType -> longest single session of that type, for per-type "power" badges (e.g. "Самый мощный заплыв")
  list.forEach((e) => {
    points += e.points || 0;
    if (e.type === "steps") totalSteps += e.steps;
    if (e.type === "workout") {
      totalWorkouts += 1;
      totalWorkoutMinutes += e.workoutMinutes;
      if (e.workoutMinutes > maxWorkoutMinutes) maxWorkoutMinutes = e.workoutMinutes;
      if (e.workoutType) {
        workoutTypesUsed[e.workoutType] = true;
        if (e.workoutMinutes > (maxWorkoutMinutesByType[e.workoutType] || 0)) maxWorkoutMinutesByType[e.workoutType] = e.workoutMinutes;
      }
    }
  });
  Object.values(agg).forEach((d) => { if (d.steps > maxDaySteps) maxDaySteps = d.steps; });
  return { totalSteps, totalWorkouts, totalWorkoutMinutes, points, maxDaySteps, maxWorkoutMinutes, workoutTypesUsed, maxWorkoutMinutesByType, entryCount: list.length, agg };
}

// Pauses belong to an account, not to a team. Reasons deliberately never leave the form.
let pauseCache = {};
let pauseListeners = new Map();
let pauseLoaded = false;
let pauseBusy = false;
let activityWritesPending = 0;
let pauseRefundPending = false;
let pauseActivitiesLoaded = false;
let pauseCalendarMonth = null;
let pauseConfirmationDate = null;
let pauseUtcOffset = -new Date().getTimezoneOffset();

function pauseOwner(login) {
  if (!useCloud) return `demo-${login}`;
  if (currentUser?.login === login) return firebase.auth().currentUser?.uid;
  return profiles[login]?.accountUid;
}
function pauseDatesFor(login) {
  return RestStreak.dates(pauseCache[pauseOwner(login)]);
}
function hasActivityOn(login, date) {
  const day = dailyAggregates(login)[date];
  return !!day && (day.steps > 0 || day.workoutMinutes > 0);
}
function pauseRemaining() {
  const month = pauseCache[pauseOwner(currentUser.login)]?.[getTodayStr().slice(0, 7)] || {};
  return Math.max(0, RestStreak.LIMIT - Object.keys(month).length);
}
function detachPauseSubscriptions() {
  pauseActivitiesLoaded = false;
  for (const [uid, callback] of pauseListeners) db.ref(`streakPauses/${uid}`).off('value', callback);
  pauseListeners.clear();
}
async function loadMyPauses() {
  if (!useCloud) {
    try { pauseCache = JSON.parse(localStorage.getItem('tc_streakPauses') || '{}'); } catch { pauseCache = {}; }
    pauseLoaded = true;
    return;
  }
  const uid = firebase.auth().currentUser.uid;
  pauseLoaded = false;
  try {
    // Fixed account UTC offset avoids changing the day/quota when travelling.
    const offset = await db.ref(`users/${uid}/streakUtcOffset`).transaction(value => value === null ? -new Date().getTimezoneOffset() : value);
    pauseUtcOffset = offset.snapshot.val();
    const snap = await db.ref(`streakPauses/${uid}`).once('value');
    pauseCache[uid] = snap.val() || {};
    pauseLoaded = true;
  } catch (error) {
    console.warn('Не удалось загрузить паузы стрика:', error);
  }
}
function syncPauseSubscriptions() {
  if (!useCloud || !currentUser) return;
  const ownUid = firebase.auth().currentUser?.uid;
  const wanted = new Set([ownUid, ...Object.values(profiles).map(profile => profile.accountUid)].filter(Boolean));
  for (const [uid, callback] of pauseListeners) {
    if (!wanted.has(uid)) {
      db.ref(`streakPauses/${uid}`).off('value', callback);
      pauseListeners.delete(uid);
    }
  }
  for (const uid of wanted) {
    if (pauseListeners.has(uid)) continue;
    const callback = snap => {
      pauseCache[uid] = snap.val() || {};
      if (uid === ownUid) {
        pauseLoaded = true;
        if (pauseActivitiesLoaded && !activityWritesPending && hasActivityOn(currentUser.login, getTodayStr())) refundPauseForActivity(getTodayStr());
      }
      rerenderCurrentTab();
    };
    pauseListeners.set(uid, callback);
    db.ref(`streakPauses/${uid}`).on('value', callback, error => {
      if (uid === ownUid) pauseLoaded = false;
      console.warn('Паузы стрика недоступны:', error);
      rerenderCurrentTab();
    });
  }
}
function pauseBlockReason() {
  if (RestStreak.frozen(getTodayStr(), activeTeamMeta)) return "Серия заморожена до новой цели или продления текущей. Личные паузы сохраняются.";
  if (!pauseLoaded) return 'Паузы не загружены. Обновите страницу, чтобы повторить загрузку.';
  const today = getTodayStr();
  if (hasActivityOn(currentUser.login, today)) return 'Сегодня уже есть активность — пауза не нужна.';
  if (pauseDatesFor(currentUser.login).has(today)) return '';
  if (pauseRemaining() === 0) return 'Все 5 пауз использованы. Новые появятся в следующем месяце.';
  if (computeStreak(currentUser.login).current === 0) return 'Начните серию с активности — затем её можно будет сохранить паузой.';
  return '';
}
async function changeTodayPause(remove, expectedDate = getTodayStr()) {
  const date = getTodayStr();
  if (date !== expectedDate) throw new Error('Начался новый день. Откройте форму ещё раз.');
  if (!remove) {
    const reason = pauseBlockReason();
    if (reason) throw new Error(reason);
  }
  const uid = pauseOwner(currentUser.login);
  const monthKey = date.slice(0, 7);
  const expiresAt = Date.parse(`${date}T00:00:00Z`) + 86400000 - pauseUtcOffset * 60000;
  if (useCloud) {
    const result = await db.ref(`streakPauses/${uid}/${monthKey}`).transaction(month =>
      RestStreak.changeMonth(month, date, remove, expiresAt, firebase.database.ServerValue.TIMESTAMP), undefined, false);
    if (!result.committed) throw new Error('Все 5 пауз этого месяца уже использованы.');
    (pauseCache[uid] ||= {})[monthKey] = result.snapshot.val() || {};
  } else {
    const months = pauseCache[uid] ||= {};
    const next = RestStreak.changeMonth(months[monthKey], date, remove, expiresAt, Date.now());
    if (!next) throw new Error('Все 5 пауз этого месяца уже использованы.');
    months[monthKey] = next;
    localStorage.setItem('tc_streakPauses', JSON.stringify(pauseCache));
  }
  rerenderCurrentTab();
}
async function refundPauseForActivity(date) {
  if (pauseRefundPending || !currentUser || date !== getTodayStr() || !pauseDatesFor(currentUser.login).has(date)) return;
  pauseRefundPending = true;
  try {
    await changeTodayPause(true, date);
    showToast('❄️', 'Активность записана — пауза возвращена');
  } catch (error) {
    showToast('⚠️', 'Активность записана. Не удалось вернуть паузу — нажмите «Отменить паузу».');
  } finally { pauseRefundPending = false; }
}
async function saveActivityWithPauseRefund(id, entry, patch = null) {
  const login = currentUser.login;
  const owner = pauseOwner(login);
  const date = entry.date;
  const ref = db.ref(teamPath(`activities/${login}/${id}`));
  activityWritesPending++;
  try {
    if (patch) await ref.update(patch);
    else await ref.set(entry);
    if (currentUser && pauseOwner(currentUser.login) === owner) await refundPauseForActivity(date);
  } catch (error) { reportActivitySaveError(error); }
  finally { activityWritesPending--; }
}
function reportActivitySaveError(error) {
  console.warn('Ошибка сохранения активности:', error);
  showToast('⚠️', 'Не удалось сохранить активность. Проверьте соединение.');
}
function renderPauseCard() {
  const today = getTodayStr();
  const paused = pauseDatesFor(currentUser.login).has(today);
  const active = hasActivityOn(currentUser.login, today);
  const blocked = pauseBlockReason();
  $('#pauseBalance').textContent = pauseLoaded ? `❄️ ${pauseRemaining()} из 5` : 'Загрузка…';
  const frozen = RestStreak.frozen(today, activeTeamMeta);
  $('#openPauseBtn').hidden = paused || frozen;
  $('#openPauseBtn').disabled = pauseBusy || !!blocked;
  $('#cancelPauseBtn').hidden = !paused;
  $('#cancelPauseBtn').disabled = pauseBusy;
  $('#pauseStatus').textContent = paused
    ? (active ? 'Сегодня есть активность. Отмените паузу, чтобы вернуть её в остаток.' : 'Сегодня день отдыха. Стрик сохранён.')
    : blocked || 'Пауза сохраняет серию, но не добавляет дней и баллов.';
  if (paused && !active) $('#homeStreak').textContent = `❄️ ${computeStreak(currentUser.login).current} ${daysWord(computeStreak(currentUser.login).current)} · пауза`;
  if (frozen) {
    const streak = computeStreak(currentUser.login).current;
    $('#homeStreak').textContent = `❄️ ${streak} ${daysWord(streak)} · заморозка`;
    $('#pauseStatus').textContent = blocked;
  }
  const month = pauseCalendarMonth || today.slice(0, 7);
  const first = new Date(`${month}-01T00:00:00Z`);
  const count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  $('#pauseMonthLabel').textContent = first.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  $('#pauseNextMonth').disabled = month >= today.slice(0, 7);
  const cells = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(day => `<span class="pause-weekday">${day}</span>`);
  for (let i = 0; i < (first.getUTCDay() + 6) % 7; i++) cells.push('<span></span>');
  const rests = pauseDatesFor(currentUser.login);
  const agg = dailyAggregates(currentUser.login);
  for (let day = 1; day <= count; day++) {
    const date = `${month}-${pad(day)}`;
    const frozenDay = date <= today && RestStreak.frozen(date, activeTeamMeta);
    const active = !frozenDay && date <= today && agg[date] && (agg[date].steps > 0 || agg[date].workoutMinutes > 0);
    const rest = frozenDay || (date <= today && !active && rests.has(date));
    const label = frozenDay ? 'Заморозка между целями' : active ? 'Активность' : rest ? 'День отдыха' : date > today ? 'Впереди' : 'Без активности';
    cells.push(`<div class="pause-day ${active ? 'active' : rest ? 'rest' : ''} ${date === today ? 'today' : ''} ${date > today ? 'future' : ''}" aria-label="${date}: ${label}"><span>${day}</span><span aria-hidden="true">${active ? '🔥' : rest ? '❄️' : '·'}</span></div>`);
  }
  $('#pauseCalendar').innerHTML = cells.join('');
}
function wirePauseEvents() {
  for (const [id, direction] of [['pausePrevMonth', -1], ['pauseNextMonth', 1]]) {
    $('#' + id).addEventListener('click', () => {
      const date = new Date(`${pauseCalendarMonth || getTodayStr().slice(0, 7)}-01T00:00:00Z`);
      date.setUTCMonth(date.getUTCMonth() + direction);
      pauseCalendarMonth = date.toISOString().slice(0, 7);
      renderPauseCard();
    });
  }
  $('#openPauseBtn').addEventListener('click', () => {
    $('#pauseForm').reset();
    $('#pauseOtherField').hidden = true;
    $('#pauseError').hidden = true;
    pauseConfirmationDate = getTodayStr();
    $('#pauseConfirmText').textContent = `Сегодня будет день отдыха. Стрик сохранится, останется ${Math.max(0, pauseRemaining() - 1)} из 5 пауз в этом месяце.`;
    openModal('pauseModal');
    $('#pauseReason').focus();
  });
  $('#pauseReason').addEventListener('change', () => {
    $('#pauseOtherField').hidden = $('#pauseReason').value !== 'other';
    if ($('#pauseOtherField').hidden) $('#pauseOther').value = '';
  });
  $('#pauseForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (pauseBusy || !['energy', 'unwell', 'recovery', 'other'].includes($('#pauseReason').value)) return;
    pauseBusy = true;
    $('#confirmPauseBtn').disabled = true;
    $('#pauseError').hidden = true;
    try {
      await changeTodayPause(false, pauseConfirmationDate);
      // Covers an activity committed on another device while the transaction ran.
      if (hasActivityOn(currentUser.login, getTodayStr())) await refundPauseForActivity(getTodayStr());
      closeModal('pauseModal');
      showToast('❄️', 'День отдыха сохранён');
    } catch (error) {
      $('#pauseError').textContent = error.code ? 'Не удалось сохранить паузу. Проверьте соединение и правила Firebase.' : error.message;
      $('#pauseError').hidden = false;
    } finally {
      pauseBusy = false;
      $('#confirmPauseBtn').disabled = false;
      if (currentUser) renderPauseCard();
    }
  });
  $('#cancelPauseBtn').addEventListener('click', async () => {
    if (pauseBusy) return;
    pauseBusy = true;
    renderPauseCard();
    try { await changeTodayPause(true); showToast('❄️', 'Пауза возвращена'); }
    catch { showToast('⚠️', 'Не удалось отменить паузу. Проверьте соединение.'); }
    finally { pauseBusy = false; if (currentUser) renderPauseCard(); }
  });
  // Refresh when an open tab crosses midnight or the month boundary.
  setInterval(() => { if (currentUser && currentTab === 'home') renderHome(); }, 60000);
}

function computeStreak(login) {
  const agg = dailyAggregates(login);
  const active = Object.keys(agg).filter(date => agg[date].steps > 0 || agg[date].workoutMinutes > 0);
  return RestStreak.compute(active, pauseDatesFor(login), getTodayStr(), activeTeamMeta);
}

function computeTeamTotals() {
  let totalSteps = 0, totalPoints = 0, totalWorkouts = 0;
  const today = getTodayStr();
  let todaySteps = 0;
  USERS.forEach((u) => {
    const t = computeTotals(u.login);
    totalSteps += t.totalSteps;
    totalPoints += t.points;
    totalWorkouts += t.totalWorkouts;
    const agg = dailyAggregates(u.login);
    if (agg[today]) todaySteps += agg[today].steps;
  });
  return { totalSteps, totalPoints, totalWorkouts, todaySteps };
}

// Achievements are lifetime/account-level too (same reasoning as
// computeLifetimeStats, which this is built from) — team_spirit and
// almost_there are the two exceptions, since "300k steps as a team" and
// "days until the trip" are inherently about the currently active team,
// not a personal lifetime figure.
function computeAchievements(login) {
  const lifetime = computeLifetimeStats(login);
  const totals = { totalSteps: lifetime.totalSteps, totalWorkouts: lifetime.totalWorkouts, totalWorkoutMinutes: lifetime.totalWorkoutMinutes, points: lifetime.points, maxDaySteps: lifetime.maxDaySteps, maxWorkoutMinutes: lifetime.maxWorkoutMinutes, entryCount: lifetime.entryCount };
  const streak = { best: lifetime.bestStreak };
  const teamTotals = computeTeamTotals();
  const daysLeft = computeDaysLeft();
  const workoutTypesUsed = lifetime.workoutTypesUsed || {};
  const maxWorkoutMinutesByType = lifetime.maxWorkoutMinutesByType || {};
  const ctx = { totals, streak, teamTotals, daysLeft, workoutTypesUsed, maxWorkoutMinutesByType };
  return ACHIEVEMENTS.map((a) => ({ ...a, unlocked: a.check(ctx) }));
}

// Same totals/best-streak math as computeTotals/computeStreak, but takes a
// raw activities-for-one-login object as a plain argument instead of
// reading it off the module-level `activities` cache — needed by leaveTeam,
// which can act on a team that isn't the one currently loaded into that
// cache (see summary at its call site).
function summarizeActivityEntries(entriesObj, restDates = new Set(), meta = {}) {
  const list = Object.values(entriesObj || {});
  let totalSteps = 0, totalWorkouts = 0, totalWorkoutMinutes = 0, points = 0, maxWorkoutMinutes = 0;
  const byDate = {};
  const stepsByDate = {};
  const workoutTypesUsed = {};
  const maxWorkoutMinutesByType = {};
  list.forEach((e) => {
    points += e.points || 0;
    if (e.type === "steps") { totalSteps += e.steps; stepsByDate[e.date] = (stepsByDate[e.date] || 0) + e.steps; }
    if (e.type === "workout") {
      totalWorkouts += 1;
      totalWorkoutMinutes += e.workoutMinutes;
      if (e.workoutMinutes > maxWorkoutMinutes) maxWorkoutMinutes = e.workoutMinutes;
      if (e.workoutType) {
        workoutTypesUsed[e.workoutType] = true;
        if (e.workoutMinutes > (maxWorkoutMinutesByType[e.workoutType] || 0)) maxWorkoutMinutesByType[e.workoutType] = e.workoutMinutes;
      }
    }
    const add = (e.type === "steps" ? e.steps : 0) + (e.type === "workout" ? e.workoutMinutes : 0);
    byDate[e.date] = (byDate[e.date] || 0) + add;
  });
  const maxDaySteps = Object.values(stepsByDate).reduce((m, v) => Math.max(m, v), 0);
  const activeDates = Object.keys(byDate).filter((d) => byDate[d] > 0).sort();
  const best = RestStreak.compute(activeDates, restDates, getTodayStr(), meta).best;
  return { totalSteps, totalWorkouts, totalWorkoutMinutes, points, bestStreak: best, entryCount: list.length, maxDaySteps, maxWorkoutMinutes, workoutTypesUsed, maxWorkoutMinutesByType };
}

// ---------- GOAL LIFECYCLE (close current goal → history → start new one) ----------

// All-time per-member snapshot frozen into history when a goal closes.
// Deliberately not scoped to "just this cycle" — activities are never
// reset/tagged per-cycle (that would risk losing data and would break the
// lifetime achievements like "100K клуб"), so this is simply "where everyone
// stood at the moment this goal wrapped up".
function computeGoalSummary() {
  const summary = {};
  USERS.forEach((u) => {
    const totals = computeTotals(u.login);
    const streak = computeStreak(u.login);
    summary[u.login] = {
      name: u.name,
      totalSteps: totals.totalSteps,
      totalWorkouts: totals.totalWorkouts,
      totalWorkoutMinutes: totals.totalWorkoutMinutes,
      points: totals.points,
      bestStreak: streak.best,
      maxDaySteps: totals.maxDaySteps,
      maxWorkoutMinutes: totals.maxWorkoutMinutes,
      workoutTypesUsed: totals.workoutTypesUsed,
      maxWorkoutMinutesByType: totals.maxWorkoutMinutesByType,
      entryCount: totals.entryCount
    };
  });
  return summary;
}

// "Профиль" (and the Награды achievements computed from it — see
// computeAchievements) shows steps/workouts/points/streak as belonging to
// the PERSON, not to whichever team happens to be open right now —
// switching teams, joining an additional one, or having left one must
// never make these drop back to zero. Combines three sources:
//   1. the currently active team's live totals (computeTotals/computeStreak
//      already reflect that team's *entire* history, since activities are
//      never reset — see computeGoalSummary's comment above)
//   2. every OTHER team this account is STILL an active member of, from
//      otherTeamsLiveStats (refreshOtherTeamsLiveStats) — this is what
//      keeps things like streak/awards from looking reset right after
//      joining a second team while the first one is still ongoing
//   3. the latest known snapshot of every team this account HAS LEFT (or
//      whose goal closed), from personalGoals — snapshots are "cumulative
//      total at that moment", not per-cycle deltas, so only the single
//      most recent one per team is used (adding every snapshot for the
//      same team would double-count), and any team already covered by #2
//      is skipped here (its live totals are a superset of any snapshot).
function computeLifetimeStats(login) {
  const live = computeTotals(login);
  const liveStreak = computeStreak(login);
  const stillActiveTeamIds = new Set(Object.keys(otherTeamsLiveStats));

  const latestByTeam = {};
  Object.values(personalGoals || {}).forEach((h) => {
    if (h.teamId === activeTeamId) return; // superseded by the live totals above
    if (stillActiveTeamIds.has(h.teamId)) return; // superseded by otherTeamsLiveStats below
    const s = h.summary && h.summary[h.myLogin];
    if (!s) return;
    const existing = latestByTeam[h.teamId];
    if (!existing || (h.closedAt || 0) > existing.closedAt) {
      latestByTeam[h.teamId] = { ...s, closedAt: h.closedAt || 0 };
    }
  });

  let totalSteps = live.totalSteps;
  let totalWorkouts = live.totalWorkouts;
  let totalWorkoutMinutes = live.totalWorkoutMinutes;
  let points = live.points;
  let bestStreak = liveStreak.best;
  let maxDaySteps = live.maxDaySteps;
  let maxWorkoutMinutes = live.maxWorkoutMinutes;
  let entryCount = live.entryCount;
  const workoutTypesUsed = { ...(live.workoutTypesUsed || {}) }; // union across every source below — a type tried in ANY team counts
  const maxWorkoutMinutesByType = { ...(live.maxWorkoutMinutesByType || {}) }; // per-type max across every source — longest swim/run/etc across every team

  const addSource = (s) => {
    totalSteps += s.totalSteps || 0;
    totalWorkouts += s.totalWorkouts || 0; // 0 for entries frozen before this field existed
    totalWorkoutMinutes += s.totalWorkoutMinutes || 0;
    points += s.points || 0;
    if ((s.bestStreak || 0) > bestStreak) bestStreak = s.bestStreak;
    if ((s.maxDaySteps || 0) > maxDaySteps) maxDaySteps = s.maxDaySteps || 0;
    if ((s.maxWorkoutMinutes || 0) > maxWorkoutMinutes) maxWorkoutMinutes = s.maxWorkoutMinutes || 0;
    if (s.workoutTypesUsed) Object.keys(s.workoutTypesUsed).forEach((t) => { workoutTypesUsed[t] = true; });
    if (s.maxWorkoutMinutesByType) {
      Object.keys(s.maxWorkoutMinutesByType).forEach((t) => {
        if (s.maxWorkoutMinutesByType[t] > (maxWorkoutMinutesByType[t] || 0)) maxWorkoutMinutesByType[t] = s.maxWorkoutMinutesByType[t];
      });
    }
    entryCount += s.entryCount || 0; // 0 for snapshots frozen before this field existed
  };
  Object.values(latestByTeam).forEach(addSource);
  Object.values(otherTeamsLiveStats).forEach(addSource);

  return { totalSteps, totalWorkouts, totalWorkoutMinutes, points, bestStreak, maxDaySteps, maxWorkoutMinutes, workoutTypesUsed, maxWorkoutMinutesByType, entryCount };
}

// Called after every meta load/update — cheap no-op unless the trip date has
// actually passed and nobody's closed it yet. There's no server/cron here,
// so this only fires when someone has the app open on/after the date; that's
// an accepted limitation of a client-only Firebase app.
function checkGoalClosure() {
  if (!useCloud || !activeTeamMeta) return;
  if (activeTeamMeta.status === "completed") return;
  if (!activeTeamMeta.tripDate) return;
  if (activeTeamMeta.tripDate < getTodayStr()) closeActiveGoal();
}

// Compare the goal date inside the transaction so a concurrent extension wins.
async function closeActiveGoal() {
  if (closingGoal) return;
  closingGoal = true;
  try {
    const closedAt = Date.now();
    const teamId = activeTeamId;
    const goal = activeTeamMeta;
    const historyEntry = {
      name: goal.name || "",
      destination: goal.destination || "",
      tripDate: goal.tripDate,
      startedAt: goal.createdAt || null,
      closedAt,
      summary: computeGoalSummary()
    };
    const result = await db.ref(`teams/${teamId}/meta`).transaction(meta => {
      if (!meta || meta.status === "completed" || meta.tripDate !== goal.tripDate ||
          meta.createdAt !== goal.createdAt || meta.tripDate >= getTodayStr()) return;
      return { ...meta, status: "completed", closedAt };
    }, undefined, false);
    if (result.committed) await db.ref(`teams/${teamId}/history`).push().set(historyEntry);
  } finally {
    closingGoal = false;
  }
}

// Posts a system reminder ("📅 Посмотрите итоги недели в профиле!") into the
// feed once every Monday, per team — nudging people toward the Итоги недели
// card in Профиль (see renderWeeklyDigest). There's no server/cron here
// (same accepted limitation as checkGoalClosure above), so this only fires
// when someone actually has the app open on Monday; it's checked once per
// team-session load in subscribeToActiveTeam. Guard field is
// teams/{teamId}/lastWeeklyDigestDate (a YYYY-MM-DD string) — same
// transaction-race pattern as closeActiveGoal's meta/status: several
// teammates can easily open the app around the same moment on a Monday, and
// a plain read-then-write would risk posting the reminder twice. Only the
// one client whose transaction actually flips the date to today gets
// committed === true and goes on to write the post; everyone else sees
// today's date already there, aborts, and does nothing.
async function checkWeeklyDigestPost() {
  if (!useCloud || !db) return; // local demo mode = single tab, no race to solve, skip entirely
  if (new Date().getDay() !== 1) return; // 0 = Sunday ... 1 = Monday
  const todayStr = getTodayStr();
  try {
    const result = await db.ref(teamPath("lastWeeklyDigestDate")).transaction((current) => {
      if (current === todayStr) return; // abort — already posted today
      return todayStr;
    });
    if (!result.committed) return; // another client already won this Monday
    const id = randomId();
    const post = {
      id,
      login: "system",
      name: "Squad Challenge",
      text: "📅 Посмотрите итоги недели в профиле!",
      hasPhoto: false,
      ts: Date.now()
    };
    await db.ref(teamPath(`posts/${id}`)).set(post);
  } catch (e) { /* best-effort — a missed Monday isn't worth surfacing an error for */ }
}

// Only team owners can edit the active trip or start a new goal (per-team
// role, not global). Starting a new goal reuses the same meta node as the
// original team — roster, invite code and the activity feed all carry over
// untouched; only the name/destination/date cycle resets and status flips
// back to "active" (closedAt cleared).
function isTeamOwner() {
  return !!currentUser && currentUser.role === "owner";
}

// ---------- AUTH ----------
// No passwords are ever stored in a file. When Firebase is configured, real
// authentication happens through Firebase Authentication: the first time
// someone signs in with a given email, that password is registered for them
// (Firebase hashes and stores it securely); every login after that verifies
// against Firebase, never against anything we control. Which name goes with
// that account, and which team(s) they're in, is separate — see
// resolveActiveTeam/createTeam/joinTeamByCode.
function firebaseAuthErrorText(err) {
  const map = {
    "auth/weak-password": "Пароль должен быть не короче 6 символов.",
    "auth/invalid-email": "Некорректный email.",
    "auth/too-many-requests": "Слишком много попыток входа, попробуйте чуть позже.",
    "auth/network-request-failed": "Нет соединения с сервером.",
    "auth/user-disabled": "Этот аккаунт отключён."
  };
  return (err && map[err.code]) || "Не удалось войти. Попробуйте ещё раз.";
}

// Seven days from Firebase's original sign-in time, not from the last visit.
const AUTH_SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
let authSessionReady = false;
let authSessionExpiresAt = 0;
let authSessionTimer = null;

function sessionExpiresAt(authTime) {
  const signedInAt = Date.parse(authTime);
  return Number.isFinite(signedInAt) ? signedInAt + AUTH_SESSION_MAX_AGE : 0;
}
function checkSessionExpiry() {
  if (authSessionExpiresAt && Date.now() >= authSessionExpiresAt) logout();
}
async function validateAuthSession(user) {
  // A forced refresh also rejects revoked/disabled accounts when restoring.
  const token = await user.getIdTokenResult(true);
  const expiresAt = sessionExpiresAt(token.authTime);
  if (expiresAt <= Date.now()) return false;
  clearTimeout(authSessionTimer);
  authSessionExpiresAt = expiresAt;
  authSessionTimer = setTimeout(checkSessionExpiry, Math.min(expiresAt - Date.now(), AUTH_SESSION_MAX_AGE));
  return true;
}
async function prepareAuthSession() {
  authSessionReady = false;
  if (!useCloud) return null;
  const auth = firebase.auth();
  await auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
  const user = await new Promise((resolve, reject) => {
    const unsubscribe = auth.onAuthStateChanged(user => { unsubscribe(); resolve(user); }, reject);
  });
  if (user) {
    try {
      if (await validateAuthSession(user)) {
        authSessionReady = true;
        return user;
      }
    } catch (error) {
      // Network failures retain the stored session for a later retry, but never open the app.
      if (!["auth/user-disabled", "auth/user-token-expired", "auth/invalid-user-token"].includes(error.code)) throw error;
    }
    await auth.signOut();
  }
  authSessionReady = true;
  return null;
}

async function attemptLogin(emailRaw, password, mode) {
  const email = typeof emailRaw === "string" ? emailRaw.trim().toLowerCase() : "";
  if (!email || typeof password !== "string" || !password.trim()) {
    return { ok: false, error: "Введите email и пароль." };
  }
  if (!useCloud) {
    return { ok: false, error: "Сервис входа недоступен. Проверьте соединение и обновите страницу." };
  }
  if (!authSessionReady) {
    return { ok: false, error: "Сервис входа ещё не готов. Обновите страницу и попробуйте снова." };
  }

  try {
    if (mode === "register") {
      try {
        const cred = await firebase.auth().createUserWithEmailAndPassword(email, password);
        if (!await validateAuthSession(cred.user)) throw new Error("Session expired");
        return { ok: true, uid: cred.user.uid, email: cred.user.email, isNew: true };
      } catch (signUpErr) {
        if (signUpErr.code === "auth/email-already-in-use") {
          return { ok: false, error: "Такой email уже зарегистрирован — переключитесь на «Войти»." };
        }
        return { ok: false, error: firebaseAuthErrorText(signUpErr) };
      }
    }

    try {
      const cred = await firebase.auth().signInWithEmailAndPassword(email, password);
      if (!await validateAuthSession(cred.user)) throw new Error("Session expired");
      return { ok: true, uid: cred.user.uid, email: cred.user.email, isNew: false };
    } catch (signInErr) {
      const notRegistered = ["auth/user-not-found", "auth/invalid-credential", "auth/wrong-password"].includes(signInErr.code);
      if (notRegistered) {
        return { ok: false, error: "Не нашли аккаунт с таким email и паролем. Если вы ещё не регистрировались — переключитесь на «Регистрация»." };
      }
      return { ok: false, error: firebaseAuthErrorText(signInErr) };
    }
  } catch (fatalErr) {
    // firebase.auth() itself threw (e.g. SDK blocked/failed to load) — never
    // leave the login button stuck, surface a clear message instead.
    console.warn("Firebase Auth недоступен:", fatalErr);
    return { ok: false, error: "Не удалось связаться с сервером входа. Проверьте соединение и попробуйте ещё раз." };
  }
}

// Detaches the live listeners for whichever team was previously active —
// needed now that different logins on the same page can mean different
// teams, so a stale listener from a previous session can't leak data across.
function detachTeamListeners() {
  detachPauseSubscriptions();
  if (!useCloud || !db) return;
  ["activities", "comments", "reactions", "profiles", "meta", "members", "history", "posts"].forEach((node) => {
    db.ref(teamPath(node)).off();
  });
  if (notifSeenListenerLogin) {
    db.ref(teamPath(`notifSeen/${notifSeenListenerLogin}`)).off();
    notifSeenListenerLogin = null;
  }
  notifSeenAt = 0; // next team's "seen" state hasn't loaded yet — don't carry the old one over
}

function showTeamGate() {
  $("#loginScreen").hidden = true;
  $("#appScreen").hidden = true;
  $("#teamGateScreen").hidden = false;
}

// users/{uid}/completedGoals is NOT team-scoped — attached once per login
// session (from enterTeam), not per team, so it keeps working across
// switchToTeam() calls and survives leaving the team a goal was closed in.
function subscribeToPersonalGoals(uid) {
  if (!useCloud || !db) return;
  db.ref(`users/${uid}/completedGoals`).on("value", (snap) => {
    const raw = snap.val() || {};
    // Self-heals an earlier bug where joining a team whose goal was already
    // closed could archive *every* one of that team's past goals to the new
    // member too — including ones from before they'd even joined, which
    // they never appear in the frozen summary for. Quietly deletes any
    // personal record that doesn't actually include this account's own
    // login in its summary, right as it loads, so nothing wrong stays
    // visible even for entries written before this fix existed.
    Object.entries(raw).forEach(([cycleId, h]) => {
      if (!h.summary || !h.myLogin || !h.summary[h.myLogin]) {
        delete raw[cycleId];
        db.ref(`users/${uid}/completedGoals/${cycleId}`).set(null);
      }
    });
    personalGoals = raw;
    rerenderCurrentTab();
  });
}
function unsubscribePersonalGoals(uid) {
  if (!useCloud || !db || !uid) return;
  db.ref(`users/${uid}/completedGoals`).off();
}

// Copies any of the active team's closed goals this account doesn't
// already have a personal copy of into users/{uid}/completedGoals. Runs
// every time teamHistory changes (including the very first time it's
// fetched after entering a team), so a person only needs to have opened
// the app at least once while still a member for it to end up in their own
// permanent record — see leaveTeam() for the one extra safety pass right
// before someone actually leaves.
function archiveTeamHistoryToPersonalRecord() {
  if (!useCloud || !firebase.auth().currentUser || !currentUser) return;
  const uid = firebase.auth().currentUser.uid;
  Object.entries(teamHistory || {}).forEach(([cycleId, h]) => {
    if (personalGoals[cycleId]) return;
    // Only claim a closed goal as "mine" if I actually appear in its frozen
    // summary — someone who joins the team *after* a goal already closed
    // (or was still on the team-gate screen at the time) wasn't part of
    // that run and shouldn't see it in their own "Завершённые цели".
    if (!h.summary || !h.summary[currentUser.login]) return;
    db.ref(`users/${uid}/completedGoals/${cycleId}`).set({ ...h, teamId: activeTeamId, myLogin: currentUser.login });
  });
}

let authSubmitting = false;
let profileSetupAuth = null;

function profileInputErrors(name, nickname, avatar) {
  return {
    name: !name || name.length > 40 ? "Введите имя от 1 до 40 символов." : "",
    nickname: !/^[a-z0-9_]{3,24}$/.test(nickname) ? "От 3 до 24 символов: латинские буквы, цифры и _." : "",
    avatar: !AVATAR_ICON_KEYS.includes(avatar) ? "Выберите аватар." : ""
  };
}

function isProfileComplete(profile) {
  return !!profile && profile.onboardingCompleted === true &&
    typeof profile.name === "string" && typeof profile.nickname === "string" &&
    !Object.values(profileInputErrors(profile.name.trim(), profile.nickname, profile.avatar)).some(Boolean);
}

function showProfileSetup(uid, email, profile, displayName) {
  profileSetupAuth = { uid, email };
  $("#loginScreen").hidden = true;
  $("#teamGateScreen").hidden = true;
  $("#appScreen").hidden = true;
  $("#profileSetupScreen").hidden = false;
  const name = profile?.name || displayName || "";
  $("#setupName").value = name === "Без имени" ? "" : name;
  $("#setupNickname").value = profile?.nickname || "";
  $("#setupError").hidden = true;
  for (const key of ["name", "nickname", "avatar"]) document.getElementById(`setup-${key}-error`).hidden = true;
  const selected = AVATAR_ICON_KEYS.includes(profile?.avatar) ? profile.avatar : "face1";
  $("#setupAvatarGrid").innerHTML = AVATAR_ICON_KEYS.map((key, i) =>
    `<label class="setup-avatar"><input type="radio" name="setupAvatar" value="${key}" ${key === selected ? "checked" : ""}><img src="${avatarSrc(key)}" alt="Аватар ${i + 1}"></label>`
  ).join("");
}

async function saveOnboardingProfile(uid, name, nickname, avatar) {
  const errors = profileInputErrors(name, nickname, avatar);
  if (Object.values(errors).some(Boolean)) throw new Error("Проверьте поля профиля.");
  const owner = (await db.ref(`nicknames/${nickname}`).once("value")).val();
  if (owner && owner !== uid) throw new Error("Этот никнейм уже занят. Выберите другой.");
  const account = (await db.ref(`users/${uid}`).once("value")).val() || {};
  const profile = { ...seedTeamProfile(account.profile, name), nickname, avatar, onboardingCompleted: true };
  const updates = {
    [`users/${uid}/profile`]: profile,
    [`nicknames/${nickname}`]: uid
  };
  const oldNickname = account.profile?.nickname;
  if (oldNickname && oldNickname !== nickname && /^[a-z0-9_]{3,24}$/.test(oldNickname)) {
    updates[`nicknames/${oldNickname}`] = null;
  }
  // Keep technical member logins and their history intact; update display fields.
  for (const [teamId, membership] of Object.entries(account.memberships || {})) {
    for (const key of ["name", "nickname", "avatar"]) {
      updates[`teams/${teamId}/profiles/${membership.login}/${key}`] = profile[key];
    }
  }
  try {
    // Server rules check ownership in the same atomic write, including races.
    await db.ref().update(updates);
  } catch (error) {
    const latestOwner = (await db.ref(`nicknames/${nickname}`).once("value")).val();
    if (latestOwner && latestOwner !== uid) throw new Error("Этот никнейм уже занят. Выберите другой.");
    throw error;
  }
}

// Runs right after a successful Firebase sign-in: figures out which team
// this uid belongs to and boots straight into the app — or, for a brand-new
// person with no team yet, shows the create/join screen instead.
async function enterTeam(uid, email, displayName) {
  const profile = (await db.ref(`users/${uid}/profile`).once("value")).val();
  if (!isProfileComplete(profile)) {
    showProfileSetup(uid, email, profile, displayName);
    return;
  }
  displayName = profile.name;
  $("#profileSetupScreen").hidden = true;
  pendingAuth = { uid, email, displayName };
  teamGateMode = "login";
  subscribeToPersonalGoals(uid); // once per login session, not per team — see the function comment
  subscribeToRecipes(); // global, not team-scoped either — see the function comment
  const resolved = await resolveActiveTeam(uid, email);
  if (!resolved) {
    showTeamGate();
    return;
  }
  await activateTeam(resolved.teamId, resolved.login);
}

// Switches the app into a specific team once teamId + this person's
// per-team login are known (from resolveActiveTeam, createTeam,
// joinTeamByCode, or the team switcher). Used both at login time and
// mid-session (switching teams / just joined an additional one) — so it
// doesn't assume pendingAuth is set, and records lastActiveTeamId off the
// live Firebase Auth session so the *next* login (or app reload) comes back
// to whichever team was active most recently, not just the first one found.
async function activateTeam(teamId, login) {
  detachTeamListeners(); // in case a previous team's listeners were still attached
  activeTeamId = teamId;
  await loadTeamMembers(teamId);
  currentUser = USERS.find((u) => u.login === login) || null;
  if (!currentUser) {
    if (pendingAuth) {
      $("#loginError").textContent = "Не удалось загрузить команду. Попробуйте войти ещё раз.";
      $("#loginError").hidden = false;
    } else {
      showToast("⚠️", "Не удалось загрузить команду.");
    }
    return;
  }
  if (useCloud && firebase.auth().currentUser) {
    const uid = firebase.auth().currentUser.uid;
    const profile = (await db.ref(`users/${uid}/profile`).once("value")).val();
    if (isProfileComplete(profile)) {
      await db.ref(teamPath(`profiles/${login}`)).update({ name: profile.name, nickname: profile.nickname, avatar: profile.avatar, accountUid: uid });
    }
    await db.ref(`users/${uid}/lastActiveTeamId`).set(teamId);
  }
  await loadMyPauses();
  await subscribeToActiveTeam();
  pendingAuth = null;
  showApp();
  // Fire-and-forget: picks up live totals for every OTHER team this
  // account is still in (see refreshOtherTeamsLiveStats), then re-renders
  // Профиль if that's what's on screen once the fetch resolves — avoids
  // blocking the team switch itself on this.
  refreshOtherTeamsLiveStats().then(() => { if (currentTab === "profile") renderProfile(); });
}

// Jumps to a team the account already belongs to (team switcher). Looks up
// this account's per-team login from the memberships reverse-index, then
// reuses activateTeam exactly like login does.
async function switchToTeam(teamId) {
  if (!useCloud || !firebase.auth().currentUser) return;
  const uid = firebase.auth().currentUser.uid;
  const snap = await db.ref(`users/${uid}/memberships/${teamId}`).once("value");
  const membership = snap.val();
  if (!membership) return;
  await activateTeam(teamId, membership.login);
  switchTab("home");
}

// Formally leaves a team: removes this account's entry from that team's
// roster and from its own memberships reverse-index. Deliberately leaves
// activities/{login}/... and profiles/{login} untouched — same
// never-delete-activity principle as closeActiveGoal — so nothing is lost,
// it just stops counting toward that team's live roster/totals going
// forward. If the leaver was the owner, ownership passes to whoever's been
// in the team the longest afterwards (by joinedAt); if they were the only
// member, the team is simply left without one (no auto-owner to hand off
// to — a known edge case for a team that's been fully abandoned).
async function leaveTeam(teamId) {
  if (!useCloud || !firebase.auth().currentUser) return;
  const uid = firebase.auth().currentUser.uid;
  const membershipSnap = await db.ref(`users/${uid}/memberships/${teamId}`).once("value");
  const membership = membershipSnap.val();
  if (!membership) return;
  const login = membership.login;
  const isActiveTeam = teamId === activeTeamId;

  const membersSnap = await db.ref(`teams/${teamId}/members`).once("value");
  const members = membersSnap.val() || {};
  const wasOwner = members[login] && members[login].role === "owner";
  const others = Object.entries(members).filter(([l]) => l !== login);
  if (wasOwner && others.length) {
    others.sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0));
    await db.ref(`teams/${teamId}/members/${others[0][0]}/role`).set("owner");
  }

  // One last safety pass: make sure every one of this team's closed goals
  // has been copied into this account's own personal record. Normally
  // archiveTeamHistoryToPersonalRecord already keeps that up to date live,
  // but if this device never happened to have that team's history listener
  // attached, this is the last guaranteed moment to grab it before the team
  // either gets deleted outright (see below) or simply becomes unreadable
  // to this account once membership is gone.
  const historySnap = await db.ref(`teams/${teamId}/history`).once("value");
  const history = historySnap.val() || {};
  await Promise.all(Object.entries(history).map(([cycleId, h]) => {
    if (personalGoals[cycleId]) return null;
    if (!h.summary || !h.summary[login]) return null; // wasn't part of this particular closed goal
    return db.ref(`users/${uid}/completedGoals/${cycleId}`).set({ ...h, teamId, myLogin: login });
  }));

  // If the *current*, still-open cycle already has activity from this
  // person, freeze a personal snapshot of it too before they lose access —
  // otherwise leaving mid-challenge would wipe out weeks of steps/streak/
  // points from their own record, purely because the team's goal never
  // officially closed. Marked leftEarly so it renders differently from a
  // real finish line (see renderTripHistory). Reads straight from Firebase
  // rather than the module-level activities cache, since this can be a team
  // other than the one currently loaded there.
  const teamMetaSnap = await db.ref(`teams/${teamId}/meta`).once("value");
  const teamMeta = teamMetaSnap.val() || {};
  if (teamMeta.status !== "completed") {
    const [actSnap, profSnap] = await Promise.all([
      db.ref(`teams/${teamId}/activities/${login}`).once("value"),
      db.ref(`teams/${teamId}/profiles/${login}`).once("value")
    ]);
    const snap = summarizeActivityEntries(actSnap.val(), pauseDatesFor(currentUser.login), teamMeta);
    if (snap.entryCount > 0) {
      const myName = (profSnap.val() && profSnap.val().name) || login;
      const cycleId = `left-${teamId}-${Date.now()}`;
      await db.ref(`users/${uid}/completedGoals/${cycleId}`).set({
        name: teamMeta.name || "",
        destination: teamMeta.destination || "",
        tripDate: teamMeta.tripDate || "",
        startedAt: teamMeta.createdAt || null,
        closedAt: Date.now(),
        leftEarly: true,
        summary: {
          [login]: {
            name: myName,
            totalSteps: snap.totalSteps,
            totalWorkouts: snap.totalWorkouts,
            totalWorkoutMinutes: snap.totalWorkoutMinutes,
            points: snap.points,
            bestStreak: snap.bestStreak,
            maxDaySteps: snap.maxDaySteps,
            maxWorkoutMinutes: snap.maxWorkoutMinutes,
            workoutTypesUsed: snap.workoutTypesUsed,
            maxWorkoutMinutesByType: snap.maxWorkoutMinutesByType,
            entryCount: snap.entryCount
          }
        },
        teamId,
        myLogin: login
      });
    }
  }

  if (isActiveTeam) detachTeamListeners(); // stop reacting to a team we're about to remove ourselves from (or delete)

  // teams/{teamId}/... writes happen while the membership index still
  // exists — required by the stricter security rule (see README) — so the
  // users/{uid}/memberships/{teamId} removal always comes last.
  await db.ref(`teams/${teamId}/members/${login}`).set(null);

  if (others.length === 0) {
    // Last person out — the team is now a dead, ownerless shell (its
    // history is already safely archived into everyone's personal record
    // above). Delete it entirely, including its invite code, so it doesn't
    // linger forever or leave a code that silently points at nothing.
    const inviteCode = isActiveTeam
      ? activeTeamMeta.inviteCode
      : (await db.ref(`teams/${teamId}/meta/inviteCode`).once("value")).val();
    await db.ref(`teams/${teamId}`).set(null);
    if (inviteCode) await db.ref(`inviteCodes/${inviteCode}`).set(null);
  }

  await db.ref(`users/${uid}/memberships/${teamId}`).set(null);

  if (!isActiveTeam) return; // left a different team than the one currently open — nothing else to do

  const resolved = await resolveActiveTeam(uid, firebase.auth().currentUser.email);
  if (resolved) {
    await activateTeam(resolved.teamId, resolved.login);
  } else {
    // Carry the real display name over to the create/join-team screen —
    // there's no "your name" field there (it only asks for a team name /
    // invite code), so if this were left blank the next team they create or
    // join would end up named "Без имени" even though nothing about them
    // was actually lost. Read before nulling currentUser out below.
    const myName = currentUser ? currentUser.name : "";
    currentUser = null;
    pendingAuth = { uid, email: firebase.auth().currentUser.email, displayName: myName };
    teamGateMode = "login";
    showTeamGate();
  }
}

function logout() {
  $("#yearReviewScreen").hidden = true;
  yearReviewRequest += 1;
  clearTimeout(authSessionTimer);
  authSessionExpiresAt = 0;
  pauseCache = {};
  pauseLoaded = false;
  pauseCalendarMonth = null;
  profileSetupAuth = null;
  $("#profileSetupScreen").hidden = true;
  detachTeamListeners();
  if (useCloud && firebase.auth().currentUser) {
    unsubscribePersonalGoals(firebase.auth().currentUser.uid);
    unsubscribeRecipes();
    firebase.auth().signOut().catch(error => console.warn("Не удалось завершить сессию:", error));
  }
  currentUser = null;
  pendingAuth = null;
  personalGoals = {};
  recipes = {};
  localStorage.removeItem("tc_session");
  $("#appScreen").hidden = true;
  $("#teamGateScreen").hidden = true;
  $("#loginScreen").hidden = false;
  $("#loginForm").reset();
}

// ---------- RENDER: HOME ----------
function renderHome() {
  if (!currentUser) return;
  $("#homeAvatarImg").src = avatarSrc(currentUser.avatar);
  $("#homeAvatar").style.background = gradCss(currentUser.avatarGradient);
  $("#homeGreeting").textContent = `Привет, ${currentUser.name}!`;

  const streak = computeStreak(currentUser.login);
  $("#homeStreak").textContent = streak.current > 0
    ? `🔥 ${streak.current} ${daysWord(streak.current)} подряд`
    : "Начни серию сегодня!";

  renderPauseCard();
  checkGoalClosure();
  const isGoalCompleted = activeTeamMeta.status === "completed";
  $("#editTripBtn").hidden = isGoalCompleted || !isTeamOwner();
  if (isGoalCompleted) {
    $("#countdownNum").textContent = "🎉";
    $("#countdownTitle").textContent = "Цель завершена";
    $("#countdownSub").textContent = activeTripDate.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" });
  } else {
    const daysLeft = computeDaysLeft();
    $("#countdownNum").textContent = daysLeft > 0 ? daysLeft : (daysLeft === 0 ? "🎉" : "🌊");
    $("#countdownTitle").textContent = `До ${activeTeamMeta.destination || "Турции"}`;
    $("#countdownSub").textContent = activeTripDate.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" });
  }
  renderGoalCompletedCard(isGoalCompleted);

  const motivation = pick(MOTIVATION_DAILY);
  $("#motivationEmoji").textContent = motivation.emoji;
  $("#motivationText").textContent = motivation.text;

  const myGoal = currentUser.dailyGoal || DAILY_STEP_GOAL;
  const agg = dailyAggregates(currentUser.login);
  const todaySteps = (agg[getTodayStr()] && agg[getTodayStr()].steps) || 0;
  const frac = Math.max(0, Math.min(1, todaySteps / myGoal));
  const circumference = 264;
  $("#ringProgress").style.strokeDashoffset = String(circumference * (1 - frac));
  $("#ringValue").textContent = nf(todaySteps);
  $("#ringGoal").textContent = `цель · ${nf(myGoal)}`;

  const teamGoal = USERS.reduce((sum, u) => sum + (u.dailyGoal || DAILY_STEP_GOAL), 0);
  const team = computeTeamTotals();
  const teamFrac = Math.max(0, Math.min(1, team.todaySteps / teamGoal));
  $("#teamBarFill").style.width = (teamFrac * 100) + "%";
  $("#teamBarCaption").textContent = `${nf(team.todaySteps)} из ${nf(teamGoal)} шагов`;

  const teamActivityGoal = WEEKLY_ACTIVITY_GOAL_MIN * USERS.length;
  const teamActivityMin = USERS.reduce((sum, u) => sum + weeklyActivityMinutes(u.login), 0);
  const teamActivityFrac = Math.max(0, Math.min(1, teamActivityMin / teamActivityGoal));
  $("#teamWorkoutBarFill").style.width = (teamActivityFrac * 100) + "%";
  $("#teamWorkoutBarCaption").textContent = `${nf(teamActivityMin)} из ${nf(teamActivityGoal)} мин`;

  renderFriendStack();

  renderHistory();
  renderWeekChart();
}

// Overlapping avatar cluster shown next to the "Прогресс команды" title.
function renderFriendStack() {
  const wrap = $("#miniFriends");
  if (!wrap) return;
  wrap.innerHTML = USERS.map((u) => `
    <div class="friend-stack-avatar">
      <div class="avatar" style="background:${gradCss(u.avatarGradient)}"><img class="avatar-icon-img" src="${avatarSrc(u.avatar)}" alt=""></div>
    </div>`).join("");
}

function daysWord(n) {
  const n10 = n % 10, n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return "день";
  if ([2, 3, 4].includes(n10) && ![12, 13, 14].includes(n100)) return "дня";
  return "дней";
}

function renderHistory() {
  const list = Object.values(activities[currentUser.login] || {}).sort((a, b) => b.ts - a.ts).slice(0, 6);
  const el = $("#historyList");
  el.innerHTML = "";
  if (!list.length) {
    el.innerHTML = `<li class="hi-empty">Пока пусто — добавь первую активность 👆</li>`;
    return;
  }
  list.forEach((e) => {
    const li = document.createElement("li");
    li.className = "history-item";
    const mainHtml = e.type === "steps"
      ? `<span class="hi-emoji">🚶</span><span class="hi-main">${nf(e.steps)} шагов <span class="hi-date">· ${e.date}</span></span>`
      : `<span class="hi-emoji">🏋️</span><span class="hi-main">${e.workoutType}, ${e.workoutMinutes} мин${e.workoutCalories ? `, ${nf(e.workoutCalories)} ккал` : ""} <span class="hi-date">· ${e.date}</span></span>`;
    li.innerHTML = `${mainHtml}<span class="hi-points">+${e.points}</span>
      <span class="hi-actions">
        <button class="hi-edit" data-id="${e.id}" title="Изменить">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 20l.9-3.9a2 2 0 0 1 .53-.97L15.6 5c.8-.8 2.1-.8 2.9 0l.5.5c.8.8.8 2.1 0 2.9L8.87 18.57a2 2 0 0 1-.97.53L4 20z"/>
            <path d="M14 6.5l3.5 3.5"/>
          </svg>
        </button>
        <button class="hi-delete" data-id="${e.id}" title="Удалить">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 7h14"/>
            <path d="M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7"/>
            <path d="M7 7l.8 12a1.6 1.6 0 0 0 1.6 1.5h5.2a1.6 1.6 0 0 0 1.6-1.5L17 7"/>
            <path d="M10.3 11v6M13.7 11v6"/>
          </svg>
        </button>
      </span>
      ${e.note ? `<div class="hi-note">${escapeHtml(e.note)}</div>` : ""}`;
    el.appendChild(li);
  });
}

function openEditModalForEntry(entry) {
  editingEntryId = entry.id;
  if (entry.type === "steps") {
    $("#stepsInput").value = entry.steps;
    $("#stepsDate").max = getTodayStr();
    $("#stepsDate").value = entry.date;
    $("#stepsNote").value = entry.note || "";
    $("#stepsModalTitle").textContent = "Изменить шаги ✏️";
    $("#saveStepsBtn").textContent = "Сохранить изменения";
    openModal("stepsModal");
  } else {
    $("#workoutType").value = entry.workoutType;
    $("#workoutMinutes").value = entry.workoutMinutes;
    $("#workoutCalories").value = entry.workoutCalories || "";
    $("#workoutDate").max = getTodayStr();
    $("#workoutDate").value = entry.date;
    $("#workoutNote").value = entry.note || "";
    $("#workoutModalTitle").textContent = "Изменить тренировку ✏️";
    $("#saveWorkoutBtn").textContent = "Сохранить изменения";
    openModal("workoutModal");
  }
}

function updateStepsEntry(id, steps, date, note) {
  const entry = activities[currentUser.login] && activities[currentUser.login][id];
  if (!entry) return;
  entry.steps = steps;
  entry.points = pointsForSteps(steps);
  entry.date = date || entry.date;
  entry.note = note || null;
  if (useCloud) { saveActivityWithPauseRefund(id, entry, { steps: entry.steps, points: entry.points, date: entry.date, note: entry.note }); mirrorEntryToOtherTeams(id, entry); }
  else persistLocal();
  if (!useCloud) refundPauseForActivity(entry.date);
  showToast("✏️", "Запись обновлена!");
  renderHome();
}

function updateWorkoutEntry(id, type, minutes, calories, date, note) {
  const entry = activities[currentUser.login] && activities[currentUser.login][id];
  if (!entry) return;
  entry.workoutType = type;
  entry.workoutMinutes = minutes;
  entry.workoutCalories = calories || null;
  entry.points = pointsForWorkout(minutes, type);
  entry.date = date || entry.date;
  entry.note = note || null;
  if (useCloud) {
    saveActivityWithPauseRefund(id, entry, {
      workoutType: entry.workoutType,
      workoutMinutes: entry.workoutMinutes,
      workoutCalories: entry.workoutCalories,
      points: entry.points,
      date: entry.date,
      note: entry.note
    });
    mirrorEntryToOtherTeams(id, entry);
  } else {
    persistLocal();
  }
  if (!useCloud) refundPauseForActivity(entry.date);
  showToast("✏️", "Запись обновлена!");
  renderHome();
}

function deleteEntry(id) {
  if (!confirm("Удалить эту запись из истории?")) return;
  if (activities[currentUser.login]) delete activities[currentUser.login][id];
  if (comments[id]) delete comments[id];
  if (reactions[id]) delete reactions[id];
  if (useCloud) {
    db.ref(teamPath(`activities/${currentUser.login}/${id}`)).remove();
    db.ref(teamPath(`comments/${id}`)).remove();
    db.ref(teamPath(`reactions/${id}`)).remove();
    removeEntryFromOtherTeams(id);
  } else {
    persistLocal();
  }
  showToast("🗑", "Запись удалена");
  renderHome();
}

// ---------- CHART HELPERS: sparkline-style trend charts ----------
function hexToRgba(hex, alpha) {
  if (!hex) return `rgba(47, 217, 196, ${alpha})`;
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const bigint = parseInt(h, 16);
  const r = (bigint >> 16) & 255, g = (bigint >> 8) & 255, b = bigint & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function hexToHsl(hex) {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const r = parseInt(h.substr(0, 2), 16) / 255;
  const g = parseInt(h.substr(2, 2), 16) / 255;
  const b = parseInt(h.substr(4, 2), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let hue, sat, light = (max + min) / 2;
  if (max === min) { hue = sat = 0; }
  else {
    const d = max - min;
    sat = light > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: hue = (g - b) / d + (g < b ? 6 : 0); break;
      case g: hue = (b - r) / d + 2; break;
      default: hue = (r - g) / d + 4;
    }
    hue /= 6;
  }
  return { h: hue * 360, s: sat * 100, l: light * 100 };
}
// Softer, less saturated / brighter version of a hex color for calmer chart lines
function softenColor(hex, satMul = 0.55, lightAdd = 10, alpha = 1) {
  const { h, s, l } = hexToHsl(hex);
  return `hsla(${h.toFixed(1)}, ${(s * satMul).toFixed(1)}%, ${Math.min(80, l + lightAdd).toFixed(1)}%, ${alpha})`;
}

// Adds a soft neon glow behind each dataset's line as it's drawn
const neonGlowPlugin = {
  id: "neonGlow",
  beforeDatasetDraw(chart, args) {
    const ds = chart.data.datasets[args.index];
    const ctx = chart.ctx;
    ctx.save();
    ctx.shadowColor = ds.borderColor;
    ctx.shadowBlur = 3.5;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  },
  afterDatasetDraw(chart) {
    chart.ctx.restore();
  }
};

// Compares the sum of a metric over the last 7 days vs the 7 days before that
function weekOverWeekTotals(login, metric) {
  const agg = dailyAggregates(login);
  const metricKey = metric === "steps" ? "steps" : metric === "workouts" ? "workoutMinutes" : "points";
  const today = startOfDay(new Date());
  let thisWeek = 0, lastWeek = 0;
  for (let i = 0; i < 14; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const ds = formatDate(d);
    const v = agg[ds] ? agg[ds][metricKey] : 0;
    if (i < 7) thisWeek += v; else lastWeek += v;
  }
  return { thisWeek, lastWeek };
}

function renderTrendBadge(elId, pctElId, thisWeek, lastWeek) {
  const wrap = $(elId);
  const pctEl = $(pctElId);
  if (!wrap || !pctEl) return;
  if (!lastWeek) { wrap.hidden = true; return; }
  const pct = Math.round(((thisWeek - lastWeek) / lastWeek) * 100);
  wrap.hidden = false;
  pctEl.textContent = `${pct >= 0 ? "↑" : "↓"} ${Math.abs(pct)}%`;
  pctEl.classList.toggle("down", pct < 0);
}

// Draws the numeric value above every point that actually has data, so it's always
// clear which days/weeks had activity — no more "random" highlighting of just a couple points.
const valueLabelsPlugin = {
  id: "valueLabels",
  afterDatasetsDraw(chart) {
    const meta = chart.getDatasetMeta(0);
    if (!meta || !meta.data || !meta.data.length) return;
    const values = chart.data.datasets[0].data;
    const lastIdx = values.length - 1;
    const { ctx } = chart;
    ctx.save();
    ctx.font = "700 11px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.textAlign = "center";
    values.forEach((v, i) => {
      if (!v) return; // skip empty days/weeks — nothing to label
      const pt = meta.data[i];
      if (!pt) return;
      const isToday = i === lastIdx;
      ctx.fillStyle = isToday ? "#FFB020" : "#CFE38A";
      ctx.fillText(nf(v), pt.x, Math.max(12, pt.y - 12));
    });
    ctx.restore();
  }
};

function renderWeekChart() {
  const canvas = $("#weekChart");
  if (!canvas || typeof Chart === "undefined") return;
  const { labels, values } = buildBuckets(currentUser.login, chartPeriod, chartMetric);
  if (weekChartInstance) weekChartInstance.destroy();

  const wow = weekOverWeekTotals(currentUser.login, chartMetric);
  renderTrendBadge("#weekChartTrend", "#weekChartTrendPct", wow.thisWeek, wow.lastWeek);

  const ctx = canvas.getContext("2d");
  const accent = "#B7E14D"; // lime-green trend line, in the spirit of the Kalo-style reference
  const fillGrad = ctx.createLinearGradient(0, 0, 0, canvas.height || 160);
  fillGrad.addColorStop(0, hexToRgba(accent, 0.32));
  fillGrad.addColorStop(1, hexToRgba(accent, 0));

  const lastIdx = values.length - 1;
  // Every day/week that actually has data gets a visible dot; "today" (or the current
  // week/month) is always marked, even at zero, so it's clear where "now" is on the line.
  const pointRadius = values.map((v, i) => (i === lastIdx ? 5 : v > 0 ? 3.5 : 0));
  const pointHoverRadius = values.map((v, i) => (i === lastIdx ? 6 : v > 0 ? 5 : 4));
  const pointHitRadius = values.map(() => 14);
  const pointBackgroundColor = values.map((_, i) => (i === lastIdx ? "#FFB020" : accent));
  const unit = metricLabel(chartMetric);

  weekChartInstance = new Chart(ctx, {
    type: "line",
    data: {
      labels,
      datasets: [{
        label: unit,
        data: values,
        borderColor: accent,
        backgroundColor: fillGrad,
        borderWidth: 2.5,
        tension: 0.42,
        fill: true,
        pointRadius,
        pointHoverRadius,
        pointHitRadius,
        pointBackgroundColor,
        // White pops against the dark .chart-card background as a halo
        // ring around each dot; on the light theme that card is white too,
        // so the ring needs to flip dark to still read as a ring at all.
        pointBorderColor: currentTheme === "light" ? "#15331C" : "#fff",
        pointBorderWidth: 2
      }]
    },
    options: {
      responsive: true,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: true,
          backgroundColor: "rgba(23, 27, 39, 0.95)",
          titleColor: "#F4F5F7",
          bodyColor: "#F4F5F7",
          borderColor: accent,
          borderWidth: 1,
          padding: 10,
          displayColors: false,
          callbacks: {
            label: (c) => `${unit}: ${nf(c.parsed.y)}`
          }
        }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: "#6B7086", font: { size: 10.5, weight: "600" } } },
        y: { display: false, grid: { display: false } }
      }
    },
    plugins: [valueLabelsPlugin]
  });
}

function rankGoalMembers(summary) {
  const members = Object.entries(summary || {})
    .map(([login, member]) => ({ ...member, login, points: Number(member.points) || 0 }))
    .sort((a, b) => b.points - a.points);
  // Equal scores share a place, e.g. 1, 1, 3.
  members.forEach((member, index) => {
    const previous = members[index - 1];
    member.rank = previous?.points === member.points ? previous.rank : index + 1;
  });
  return members;
}

// Shows/populates the "goal completed" card on Home. Reads the frozen
// summary from the most recently closed history entry (not a live
// recompute) so the numbers stay exactly what they were the moment the
// goal closed, even if people keep quietly logging old activity after.
function renderGoalCompletedCard(isCompleted) {
  const card = $("#goalCompletedCard");
  if (!card) return;
  card.hidden = !isCompleted;
  if (!isCompleted) return;

  const entries = Object.values(teamHistory || {});
  const latest = entries.length
    ? entries.reduce((a, b) => (b.closedAt > a.closedAt ? b : a))
    : null;
  const summary = (latest && latest.summary) || computeGoalSummary();
  const name = (latest && latest.name) || activeTeamMeta.name || "Поездка";
  const tripDate = (latest && latest.tripDate) || activeTeamMeta.tripDate;

  $("#goalCompletedSub").textContent = tripDate
    ? `${name} · ${new Date(tripDate).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" })}`
    : name;

  $("#goalSummaryList").innerHTML = rankGoalMembers(summary).map((s) => {
    const u = USERS.find((user) => user.login === s.login);
    return `<li class="goal-summary-row">
      <img class="goal-summary-avatar" src="${avatarSrc(u?.avatar)}" alt="">
      <span class="goal-summary-name">${s.rank}. ${s.name || u?.name || s.login}</span>
      <span class="goal-summary-stat">${nf(s.totalSteps)} шагов · ${nf(s.totalWorkoutMinutes)} мин · ${nf(s.points)} очков</span>
    </li>`;
  }).join("");

  const isOwner = isTeamOwner();
  $("#extendGoalBtn").hidden = !isOwner;
  $("#startNewGoalBtn").hidden = !isOwner;
  $("#goalCompletedHint").hidden = isOwner;
}

const REACTION_EMOJIS = ["🔥", "👏", "💪", "🎉", "😍"];

// ---------- NOTIFICATIONS (comments/reactions on MY activity, or a
// teammate logging new activity of their own) ----------

// Maps every activityId to the login who posted it, so a comment/reaction
// can be traced back to "was this on something I posted".
function buildActivityOwnerMap() {
  const map = {};
  Object.keys(activities).forEach((login) => {
    Object.values(activities[login] || {}).forEach((e) => { map[e.id] = login; });
  });
  return map;
}

// True if, since I last opened the bell/feed, someone *else* has either
// commented on / reacted to one of my own activity entries, or logged a new
// activity entry of their own (steps or a workout).
function hasUnreadNotifications() {
  if (!currentUser) return false;
  const ownerOf = buildActivityOwnerMap();
  for (const activityId in comments) {
    if (ownerOf[activityId] !== currentUser.login) continue;
    const list = Object.values(comments[activityId] || {});
    if (list.some((c) => c.login !== currentUser.login && c.ts > notifSeenAt)) return true;
  }
  for (const activityId in reactions) {
    if (ownerOf[activityId] !== currentUser.login) continue;
    const byEmoji = reactions[activityId] || {};
    for (const emoji in byEmoji) {
      const byLogin = byEmoji[emoji] || {};
      for (const login in byLogin) {
        if (login !== currentUser.login && byLogin[login] > notifSeenAt) return true;
      }
    }
  }
  // A teammate (not me) logging a new activity entry — steps or a workout —
  // also lights up the bell, same as a comment/reaction would.
  for (const login in activities) {
    if (login === currentUser.login) continue;
    const list = Object.values(activities[login] || {});
    if (list.some((e) => e.ts > notifSeenAt)) return true;
  }
  return false;
}

function updateNotifBadge() {
  const dot = $("#notifDot");
  if (dot) dot.hidden = !hasUnreadNotifications();
}

// Called when the person taps the bell — clears the yellow marker and
// remembers the moment, both locally and (in cloud mode) on their own
// per-team record, so it stays cleared across reloads/devices.
function markNotificationsSeen() {
  notifSeenAt = Date.now();
  updateNotifBadge();
  if (useCloud && currentUser) db.ref(teamPath(`notifSeen/${currentUser.login}`)).set(notifSeenAt);
}

// ---------- RECIPES (global — a shared cookbook, not tied to any one team) ----------
// Lives at the DB root as recipes/{recipeId}, alongside teams/ and users/ —
// deliberately NOT under teams/{teamId}/..., so it's the same list no
// matter which team is currently active, and survives switching or leaving
// teams entirely. "Author" is the Firebase Auth uid (not a per-team login,
// which only needs to be unique within one team) — see recipeAuthorId.

const RECIPE_CATEGORIES = {
  breakfast: { label: "Завтрак", pluralLabel: "Завтраки", emoji: "🍳" },
  lunch:     { label: "Обед",    pluralLabel: "Обеды",    emoji: "🍲" },
  dinner:    { label: "Ужин",    pluralLabel: "Ужины",    emoji: "🌙" }
};
const RECIPE_UNITS = ["г", "мл", "шт"];

// Stable per-account identity for "who wrote this recipe", independent of
// which team (and therefore which per-team login) happens to be active.
// Falls back to a fixed key in local demo mode, where there's no real
// multi-account concept anyway.
function recipeAuthorId() {
  return (useCloud && firebase.auth().currentUser) ? firebase.auth().currentUser.uid : "local";
}

function subscribeToRecipes() {
  if (!useCloud || !db) return;
  db.ref("recipes").on("value", (snap) => {
    recipes = snap.val() || {};
    if (currentTab === "recipes") renderRecipes();
  });
}
function unsubscribeRecipes() {
  if (!useCloud || !db) return;
  db.ref("recipes").off();
}

// ---- Ingredient rows (dynamic list inside the create/edit form) ----

function createIngredientRow(ing) {
  const row = document.createElement("div");
  row.className = "ingredient-row";

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "ingredient-name-input modal-input";
  nameInput.placeholder = "Название";
  nameInput.value = (ing && ing.name) || "";

  const amountInput = document.createElement("input");
  amountInput.type = "number";
  amountInput.className = "ingredient-amount-input modal-input";
  amountInput.placeholder = "200";
  amountInput.min = "0";
  amountInput.value = (ing && ing.amount != null) ? ing.amount : "";

  const unitSelect = document.createElement("select");
  unitSelect.className = "ingredient-unit-select modal-input";
  RECIPE_UNITS.forEach((u) => {
    const opt = document.createElement("option");
    opt.value = u;
    opt.textContent = u;
    if (ing && ing.unit === u) opt.selected = true;
    unitSelect.appendChild(opt);
  });

  const delBtn = document.createElement("button");
  delBtn.type = "button";
  delBtn.className = "ingredient-row-del";
  delBtn.title = "Удалить ингредиент";
  delBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M5 7h14"/>
      <path d="M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7"/>
      <path d="M7 7l.8 12a1.6 1.6 0 0 0 1.6 1.5h5.2a1.6 1.6 0 0 0 1.6-1.5L17 7"/>
      <path d="M10.3 11v6M13.7 11v6"/>
    </svg>`;
  delBtn.addEventListener("click", () => row.remove());

  row.appendChild(nameInput);
  row.appendChild(amountInput);
  row.appendChild(unitSelect);
  row.appendChild(delBtn);
  return row;
}

function addIngredientRow(ing) {
  $("#ingredientRows").appendChild(createIngredientRow(ing));
}

function readIngredientRows() {
  return Array.from($("#ingredientRows").querySelectorAll(".ingredient-row"))
    .map((row) => ({
      name: row.querySelector(".ingredient-name-input").value.trim(),
      amount: row.querySelector(".ingredient-amount-input").value.trim(),
      unit: row.querySelector(".ingredient-unit-select").value
    }))
    .filter((ing) => ing.name); // silently drop rows nobody filled in
}

// ---- Create / edit form ----

// Toggles the enabled/disabled look of the КБЖУ fields based on the
// "Без КБЖУ" checkbox — shared by both the checkbox's change handler and
// openRecipeForm (to restore the right state when editing/reopening).
function applyRecipeMacrosState(noMacros) {
  $("#recipeMacrosGrid").classList.toggle("disabled", noMacros);
  ["#recipeCaloriesInput", "#recipeProteinInput", "#recipeFatInput", "#recipeCarbsInput"].forEach((sel) => {
    $(sel).disabled = noMacros;
  });
}

// Pass an existing recipe (with its id attached) to edit it in place, or
// call with no argument to open a blank form for a new one.
function openRecipeForm(recipe) {
  editingRecipeId = recipe ? recipe.id : null;
  recipeFormCategory = (recipe && recipe.category) || "breakfast";
  $("#recipeFormTitle").textContent = recipe ? "Изменить рецепт 🍽️" : "Новый рецепт 🍽️";
  $("#recipeNameInput").value = recipe ? recipe.name : "";
  const noMacros = !!(recipe && recipe.noMacros);
  $("#recipeNoMacrosCheckbox").checked = noMacros;
  $("#recipeCaloriesInput").value = recipe && !noMacros ? recipe.calories : "";
  $("#recipeProteinInput").value = recipe && !noMacros ? recipe.protein : "";
  $("#recipeFatInput").value = recipe && !noMacros ? recipe.fat : "";
  $("#recipeCarbsInput").value = recipe && !noMacros ? recipe.carbs : "";
  applyRecipeMacrosState(noMacros);
  $("#recipeCommentInput").value = (recipe && recipe.comment) || "";
  $("#recipeFormError").hidden = true;

  $("#recipeCategoryFormSegmented").querySelectorAll(".seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.category === recipeFormCategory);
  });

  $("#ingredientRows").innerHTML = "";
  const ingredients = (recipe && recipe.ingredients) || [];
  if (ingredients.length) ingredients.forEach((ing) => addIngredientRow(ing));
  else addIngredientRow(); // one blank row to start from, for a brand-new recipe

  openModal("recipeFormModal");
}

function saveRecipeFromForm() {
  const name = $("#recipeNameInput").value.trim();
  const ingredients = readIngredientRows();
  const noMacros = $("#recipeNoMacrosCheckbox").checked;
  const calories = parseInt($("#recipeCaloriesInput").value, 10);
  const protein = parseInt($("#recipeProteinInput").value, 10);
  const fat = parseInt($("#recipeFatInput").value, 10);
  const carbs = parseInt($("#recipeCarbsInput").value, 10);
  const comment = $("#recipeCommentInput").value.trim();

  const macrosValid = noMacros || [calories, protein, fat, carbs].every((n) => Number.isFinite(n) && n >= 0);
  if (!name || !ingredients.length || !macrosValid) {
    $("#recipeFormError").hidden = false;
    return;
  }
  $("#recipeFormError").hidden = true;

  const patch = noMacros
    ? { name, category: recipeFormCategory, ingredients, noMacros: true, calories: null, protein: null, fat: null, carbs: null, comment }
    : { name, category: recipeFormCategory, ingredients, noMacros: false, calories, protein, fat, carbs, comment };

  if (editingRecipeId) {
    // Editing never touches authorUid/authorName/createdAt — only the
    // original author can even reach this path (see openRecipeDetail's
    // isMine gate on the Редактировать button).
    if (useCloud) db.ref(`recipes/${editingRecipeId}`).update(patch);
    else { Object.assign(recipes[editingRecipeId], patch); persistLocal(); renderRecipes(); }
  } else {
    const full = { ...patch, authorUid: recipeAuthorId(), authorName: currentUser.name, createdAt: Date.now() };
    if (useCloud) {
      db.ref("recipes").push(full);
    } else {
      recipes[randomId()] = full;
      persistLocal();
      renderRecipes();
    }
  }

  closeModal("recipeFormModal");
  editingRecipeId = null;
  showToast("🍽️", "Рецепт сохранён!");
}

// ---- Detail view ----

function openRecipeDetail(id) {
  const r = recipes[id];
  if (!r) return;
  viewingRecipeId = id;
  const cat = RECIPE_CATEGORIES[r.category] || { label: r.category, emoji: "🍽️" };
  $("#recipeDetailTitle").textContent = r.name;
  $("#recipeDetailCategory").textContent = `${cat.emoji} ${cat.label}`;
  $("#recipeDetailMacros").textContent = r.noMacros
    ? "Без КБЖУ"
    : `${nf(r.calories)} ккал · Б ${nf(r.protein)} · Ж ${nf(r.fat)} · У ${nf(r.carbs)}`;
  const dateLabel = r.createdAt ? new Date(r.createdAt).toLocaleDateString("ru-RU", { day: "numeric", month: "long" }) : "";
  $("#recipeDetailMeta").textContent = `👤 Создал: ${r.authorName || "—"} · 📅 ${dateLabel}`;
  $("#recipeDetailIngredients").innerHTML = (r.ingredients || []).map((ing) => `
    <li class="recipe-ingredient-row">
      <span class="recipe-ingredient-name">${escapeHtml(ing.name)}</span>
      <span class="recipe-ingredient-amount">${escapeHtml(String(ing.amount != null ? ing.amount : ""))} ${escapeHtml(ing.unit || "")}</span>
    </li>`).join("");

  const hasComment = !!(r.comment && r.comment.trim());
  $("#recipeDetailCommentSection").hidden = !hasComment;
  if (hasComment) $("#recipeDetailComment").textContent = r.comment;

  const isMine = r.authorUid === recipeAuthorId();
  $("#editRecipeBtn").hidden = !isMine;
  $("#deleteRecipeBtn").hidden = !isMine;

  openModal("recipeDetailModal");
}

function deleteRecipe(id) {
  if (useCloud) db.ref(`recipes/${id}`).remove();
  else { delete recipes[id]; persistLocal(); renderRecipes(); }
}

// ---- List / journal ----

function matchesRecipeFilters(r) {
  if (recipeCategoryFilter !== "all" && r.category !== recipeCategoryFilter) return false;
  if (recipeMineOnly && r.authorUid !== recipeAuthorId()) return false;
  const q = recipeSearchQuery.trim().toLowerCase();
  if (q && !(r.name || "").toLowerCase().includes(q)) return false;
  return true;
}

function renderRecipes() {
  const wrap = $("#recipeList");
  const empty = $("#recipeEmpty");
  if (!wrap) return;
  const entries = Object.entries(recipes || {})
    .filter(([, r]) => matchesRecipeFilters(r))
    .sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));

  if (!entries.length) {
    wrap.innerHTML = "";
    if (empty) empty.hidden = false;
    return;
  }
  if (empty) empty.hidden = true;

  wrap.innerHTML = entries.map(([id, r]) => {
    const cat = RECIPE_CATEGORIES[r.category] || { label: r.category, emoji: "🍽️" };
    const dateLabel = r.createdAt ? new Date(r.createdAt).toLocaleDateString("ru-RU", { day: "numeric", month: "long" }) : "";
    const count = (r.ingredients || []).length;
    return `<li class="recipe-card" data-id="${id}">
      <div class="recipe-card-head">
        <span class="recipe-card-title">${escapeHtml(r.name)}</span>
        <span class="recipe-card-category">${cat.emoji} ${cat.label}</span>
      </div>
      <div class="recipe-card-macros">${r.noMacros ? "Без КБЖУ" : `${nf(r.calories)} ккал · Б ${nf(r.protein)} · Ж ${nf(r.fat)} · У ${nf(r.carbs)}`}</div>
      <div class="recipe-card-meta">👤 ${escapeHtml(r.authorName || "—")} · 📅 ${dateLabel} · ${count} ${pluralRu(count, "ингредиент", "ингредиента", "ингредиентов")}</div>
    </li>`;
  }).join("");
}

// ---------- PHOTO COMPRESSION (feed post photos) ----------
// Client-side only — resizes/re-encodes to a JPEG data URL via <canvas>, no
// libraries or a server involved. Keeping every uploaded photo small BEFORE
// it ever touches Firebase is what makes storing them in the free Realtime
// Database tier viable at all (see photos/ doc comment up top).
function compressImageFile(file, maxDim, quality) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error("Не удалось прочитать файл"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("Не удалось прочитать изображение"));
      img.onload = () => {
        let width = img.naturalWidth, height = img.naturalHeight;
        if (width > height && width > maxDim) { height = Math.round(height * (maxDim / width)); width = maxDim; }
        else if (height >= width && height > maxDim) { width = Math.round(width * (maxDim / height)); height = maxDim; }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// ---------- PHOTO CACHE (IndexedDB) ----------
// The Realtime Database Web SDK doesn't persist reads to disk (unlike its
// iOS/Android/Flutter counterparts — see photos/ doc comment up top), so
// without this a page reload would re-fetch every photo a person has ever
// scrolled past, all over again. photoCache (a plain in-memory object) only
// helps within the current tab session; IndexedDB is what actually delivers
// "seen once on this device, free after that" across reloads.
const PHOTO_DB_NAME = "tc_photo_cache";
const PHOTO_STORE_NAME = "photos";
let photoDbPromise = null;
function openPhotoDB() {
  if (!window.indexedDB) return Promise.resolve(null);
  if (photoDbPromise) return photoDbPromise;
  photoDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(PHOTO_DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(PHOTO_STORE_NAME)) {
          req.result.createObjectStore(PHOTO_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null); // cache is a nice-to-have, never block anything on it
    } catch (e) { resolve(null); }
  });
  return photoDbPromise;
}
async function getCachedPhoto(postId) {
  if (photoCache[postId]) return photoCache[postId];
  const idb = await openPhotoDB();
  if (!idb) return null;
  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(PHOTO_STORE_NAME, "readonly");
      const req = tx.objectStore(PHOTO_STORE_NAME).get(postId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch (e) { resolve(null); }
  });
}
async function setCachedPhoto(postId, dataUrl) {
  photoCache[postId] = dataUrl;
  const idb = await openPhotoDB();
  if (!idb) return;
  try {
    const tx = idb.transaction(PHOTO_STORE_NAME, "readwrite");
    tx.objectStore(PHOTO_STORE_NAME).put(dataUrl, postId);
  } catch (e) { /* best-effort cache, ignore failures */ }
}

// Fetches a post's photo (cache first, then a one-time Firebase read) and
// paints it into its placeholder — called from the IntersectionObserver in
// wirePhotoObserver, never eagerly, so cost scales with what people actually
// scroll to rather than with total history (see photos/ doc comment up top).
async function loadPostPhoto(postId, imgEl, teamId = activeTeamId) {
  const cached = await getCachedPhoto(postId);
  if (cached) { imgEl.src = cached; imgEl.classList.add("loaded"); return; }
  if (!useCloud || !db) return; // local demo mode inlines the photo already, nothing to fetch
  try {
    const snap = await db.ref(`teams/${teamId}/photos/${postId}`).once("value");
    const data = snap.val() && snap.val().data;
    if (!data) return;
    await setCachedPhoto(postId, data);
    imgEl.src = data;
    imgEl.classList.add("loaded");
  } catch (e) { /* leave the placeholder — a retry happens next time it scrolls into view */ }
}

// One shared observer for every lazy photo placeholder currently in the
// feed — cheaper than a new IntersectionObserver per post, and simple to
// tear down/recreate on every renderFeed() since the DOM nodes are fresh.
function wirePhotoObserver() {
  if (photoObserver) photoObserver.disconnect();
  photoObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      const img = entry.target;
      photoObserver.unobserve(img);
      loadPostPhoto(img.dataset.postId, img);
    });
  }, { rootMargin: "200px" });
  document.querySelectorAll(".feed-post-photo:not(.loaded)").forEach((img) => photoObserver.observe(img));
}

// ---------- RENDER: FEED ----------
function buildFeed() {
  const items = [];
  USERS.forEach((u) => {
    Object.values(activities[u.login] || {}).forEach((e) => {
      const text = e.type === "steps"
        ? `добавила ${nf(e.steps)} шагов 🚶`
        : `добавила тренировку: ${e.workoutType}, ${e.workoutMinutes} мин${e.workoutCalories ? `, ${nf(e.workoutCalories)} ккал` : ""} 🏋️`;
      items.push({ id: e.id, login: u.login, name: u.name, avatar: u.avatar, color: u.color, avatarGradient: u.avatarGradient, text, note: e.note || "", ts: e.ts, kind: "activity" });
    });
  });
  Object.values(posts || {}).forEach((p) => {
    const u = USERS.find((x) => x.login === p.login);
    items.push({
      id: p.id,
      login: p.login,
      name: p.name || (u && u.name) || "Без имени",
      avatar: u ? u.avatar : "face1",
      avatarGradient: u ? u.avatarGradient : DEFAULT_AVATAR_GRADIENT,
      text: p.text || "",
      hasPhoto: !!p.hasPhoto,
      photoData: p.photoData || null, // only present in local demo mode — cloud mode always fetches via loadPostPhoto
      ts: p.ts,
      kind: "post"
    });
  });
  items.sort((a, b) => b.ts - a.ts);
  return items; // unbounded — renderFeed slices to feedVisibleCount and drives "Загрузить ещё"
}

function renderFeed() {
  const wrap = $("#feedList");
  const allItems = buildFeed();
  const items = allItems.slice(0, feedVisibleCount);
  const loadMoreBtn = $("#feedLoadMoreBtn");
  wrap.innerHTML = "";
  if (!items.length) {
    wrap.innerHTML = `<div class="hi-empty">Пока новостей нет — добавьте активность или напишите первый пост 👆</div>`;
    loadMoreBtn.hidden = true;
    return;
  }
  items.forEach((item) => {
    const itemComments = Object.entries(comments[item.id] || {}).sort((a, b) => a[1].ts - b[1].ts);
    const itemReactions = reactions[item.id] || {};
    const el = document.createElement("div");
    el.className = "feed-item";
    el.dataset.id = item.id;

    const reactionsHtml = REACTION_EMOJIS.map((r) => {
      const logins = Object.keys(itemReactions[r] || {});
      const active = logins.includes(currentUser.login);
      return `<button class="reaction-btn${active ? " active" : ""}" type="button" data-item="${item.id}" data-emoji="${r}">${r}${logins.length ? ` <span class="reaction-count">${logins.length}</span>` : ""}</button>`;
    }).join("");

    const commentsHtml = itemComments.length
      ? `<div class="feed-comments">${itemComments.map(([cid, c]) => `
          <div class="feed-comment">
            <span><b>${escapeHtml(c.name)}:</b> ${escapeHtml(c.text)}</span>
            ${c.login === currentUser.login ? `<button class="feed-comment-del" type="button" data-item="${item.id}" data-cid="${cid}">✕</button>` : ""}
          </div>`).join("")}</div>`
      : "";

    // Activity items keep the original single-line "Имя добавила N шагов 🚶"
    // format (item.text is app-generated, safe to inline unescaped, same as
    // before). Posts are free-form user text, so it's rendered as its own
    // escaped paragraph instead of smashed into the name line, plus an
    // optional lazy-loaded photo and a delete button for the author.
    const isPost = item.kind === "post";
    const headerHtml = isPost
      ? `<div class="feed-header">
          <div class="avatar" style="background:${gradCss(item.avatarGradient)}"><img class="avatar-icon-img" src="${avatarSrc(item.avatar)}" alt=""></div>
          <div class="feed-header-text">
            <div class="feed-line"><b>${escapeHtml(item.name)}</b></div>
            <div class="feed-time">${relativeTime(item.ts)}</div>
          </div>
          ${item.login === currentUser.login ? `<button class="feed-post-del" type="button" data-item="${item.id}" title="Удалить пост">✕</button>` : ""}
        </div>
        ${item.text ? `<div class="feed-post-text">${escapeHtml(item.text)}</div>` : ""}
        ${item.hasPhoto || item.photoData
          ? `<div class="feed-post-photo-wrap"><img class="feed-post-photo${item.photoData ? " loaded" : ""}" data-post-id="${item.id}" src="${item.photoData || ""}" alt="" loading="lazy"></div>`
          : ""}`
      : `<div class="feed-header">
          <div class="avatar" style="background:${gradCss(item.avatarGradient)}"><img class="avatar-icon-img" src="${avatarSrc(item.avatar)}" alt=""></div>
          <div class="feed-header-text">
            <div class="feed-line"><b>${escapeHtml(item.name)}</b> ${item.text}</div>
            <div class="feed-time">${relativeTime(item.ts)}</div>
          </div>
        </div>
        ${item.note ? `<div class="feed-post-text">${escapeHtml(item.note)}</div>` : ""}`;

    el.innerHTML = `
      ${headerHtml}
      <div class="feed-reactions">${reactionsHtml}</div>
      ${commentsHtml}
      <div class="feed-comment-form">
        <input type="text" class="feed-comment-input" placeholder="Написать комментарий...">
        <button class="feed-comment-btn" type="button">➤</button>
      </div>`;
    wrap.appendChild(el);
  });
  loadMoreBtn.hidden = allItems.length <= items.length;
  wirePhotoObserver();
}

function addCommentFromItem(itemEl) {
  const id = itemEl.dataset.id;
  const input = itemEl.querySelector(".feed-comment-input");
  const text = input.value.trim();
  if (!text) return;
  const cid = randomId();
  const comment = { login: currentUser.login, name: currentUser.name, text, ts: Date.now() };
  if (!comments[id]) comments[id] = {};
  comments[id][cid] = comment;
  if (useCloud) db.ref(teamPath(`comments/${id}/${cid}`)).set(comment);
  else persistLocal();
  renderFeed();
}

function deleteComment(itemId, cid) {
  if (!comments[itemId] || !comments[itemId][cid]) return;
  delete comments[itemId][cid];
  if (Object.keys(comments[itemId]).length === 0) delete comments[itemId];
  if (useCloud) db.ref(teamPath(`comments/${itemId}/${cid}`)).remove();
  else persistLocal();
  renderFeed();
}

function toggleReaction(itemId, emoji) {
  if (!reactions[itemId]) reactions[itemId] = {};
  if (!reactions[itemId][emoji]) reactions[itemId][emoji] = {};
  const already = !!reactions[itemId][emoji][currentUser.login];
  if (already) {
    delete reactions[itemId][emoji][currentUser.login];
    if (useCloud) db.ref(teamPath(`reactions/${itemId}/${emoji}/${currentUser.login}`)).remove();
  } else {
    // Stored as a timestamp rather than a bare `true` — every place that
    // reads this only checks truthiness or takes Object.keys() (unaffected
    // by the value itself), so this is a safe extension. The timestamp is
    // what lets the notifications bell tell a fresh reaction from an old one.
    const ts = Date.now();
    reactions[itemId][emoji][currentUser.login] = ts;
    if (useCloud) db.ref(teamPath(`reactions/${itemId}/${emoji}/${currentUser.login}`)).set(ts);
  }
  if (Object.keys(reactions[itemId][emoji]).length === 0) delete reactions[itemId][emoji];
  if (!useCloud) persistLocal();
  renderFeed();
}

// Publishes a free-form feed post, with an optional photo. photoDataUrl is
// expected to already be a compressed JPEG data URL — compression happens
// once, right when it's picked in the compose form (so the preview thumbnail
// shows the same bytes that get uploaded), not a second time in here. Splits
// the write across posts/ (light, always live-synced) and photos/ (heavy,
// never subscribed) — see the doc comment on both up top for why. Local demo
// mode skips that split entirely: no multi-device quota to worry about, so
// the photo just rides along inline.
async function addPost(text, photoDataUrl) {
  text = (text || "").trim();
  if (!text && !photoDataUrl) return false;
  const id = randomId();
  const post = { id, login: currentUser.login, name: currentUser.name, text, hasPhoto: !!photoDataUrl, ts: Date.now() };
  posts[id] = useCloud ? post : { ...post, photoData: photoDataUrl };
  if (useCloud) {
    const updates = {};
    updates[teamPath(`posts/${id}`)] = post;
    if (photoDataUrl) updates[teamPath(`photos/${id}`)] = { data: photoDataUrl };
    db.ref().update(updates);
    // The author already has the photo in hand — cache it now so their own
    // feed doesn't flash an empty placeholder waiting to lazy-fetch what
    // they themselves just uploaded.
    if (photoDataUrl) setCachedPhoto(id, photoDataUrl);
  } else {
    persistLocal();
  }
  renderFeed();
  showToast("📰", "Пост опубликован!");
  return true;
}

function deletePost(id) {
  if (!posts[id]) return;
  if (!confirm("Удалить этот пост?")) return;
  delete posts[id];
  if (comments[id]) delete comments[id];
  if (reactions[id]) delete reactions[id];
  delete photoCache[id];
  if (useCloud) {
    const updates = {};
    updates[teamPath(`posts/${id}`)] = null;
    updates[teamPath(`photos/${id}`)] = null;
    updates[teamPath(`comments/${id}`)] = null;
    updates[teamPath(`reactions/${id}`)] = null;
    db.ref().update(updates);
  } else {
    persistLocal();
  }
  renderFeed();
}

// ---------- RENDER: TEAM ----------
function renderTeam() {
  const canvas = $("#teamChart");
  if (canvas && typeof Chart !== "undefined") {
    const teamWow = USERS.reduce((sum, u) => {
      const w = weekOverWeekTotals(u.login, teamChartMetric);
      sum.thisWeek += w.thisWeek;
      sum.lastWeek += w.lastWeek;
      return sum;
    }, { thisWeek: 0, lastWeek: 0 });
    renderTrendBadge("#teamChartTrend", "#teamChartTrendPct", teamWow.thisWeek, teamWow.lastWeek);

    let labels = [];
    const datasets = USERS.map((u) => {
      const bucket = buildBuckets(u.login, teamChartPeriod, teamChartMetric);
      labels = bucket.labels;
      const lastIdx = bucket.values.length - 1;
      const pointRadius = bucket.values.map((v, i) => (i === lastIdx ? 4 : v > 0 ? 3 : 0));
      const pointHitRadius = bucket.values.map(() => 12);
      const teamColor = teamColorFor(u.login);
      const lineColor = teamColor;
      const dotColor = teamColor;
      return {
        label: u.name,
        data: bucket.values,
        borderColor: lineColor,
        backgroundColor: "transparent",
        borderWidth: 2.2,
        tension: 0.4,
        fill: false,
        pointRadius,
        pointHoverRadius: 5,
        pointHitRadius,
        pointBackgroundColor: dotColor,
        pointBorderColor: "#15331C",
        pointBorderWidth: 1.5
      };
    });
    const teamUnit = metricLabel(teamChartMetric);
    if (teamChartInstance) teamChartInstance.destroy();
    teamChartInstance = new Chart(canvas.getContext("2d"), {
      type: "line",
      data: { labels, datasets },
      options: {
        responsive: true,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: {
            position: "bottom",
            labels: {
              // Near-white pops on the dark .chart-card; on the light theme
              // that card turns pale, so the names need to flip dark or
              // they disappear (same reasoning as pointBorderColor above).
              color: currentTheme === "light" ? "#171A16" : "#F4F5F7",
              usePointStyle: true,
              pointStyle: "rectRounded",
              boxWidth: 12,
              boxHeight: 12,
              padding: 20,
              font: { size: 11 }
            }
          },
          tooltip: {
            enabled: true,
            backgroundColor: "rgba(23, 27, 39, 0.95)",
            titleColor: "#F4F5F7",
            bodyColor: "#F4F5F7",
            borderWidth: 1,
            padding: 10,
            callbacks: {
              label: (c) => `${c.dataset.label}: ${nf(c.parsed.y)} ${teamUnit.toLowerCase()}`
            }
          }
        },
        scales: {
          x: { grid: { display: false }, ticks: { color: "#6B7086", font: { size: 10.5, weight: "600" } } },
          y: { display: false, grid: { display: false } }
        }
      },
      plugins: [neonGlowPlugin]
    });
  }

  const wrap = $("#teamList");
  wrap.innerHTML = "";
  USERS.slice().sort((a, b) => computeTotals(b.login).points - computeTotals(a.login).points).forEach((u) => {
    const t = computeTotals(u.login);
    const s = computeStreak(u.login);
    const row = document.createElement("div");
    row.className = "team-row";
    row.innerHTML = `
      <div class="avatar" style="background:${gradCss(u.avatarGradient)}"><img class="avatar-icon-img" src="${avatarSrc(u.avatar)}" alt=""></div>
      <div class="tr-info">
        <div class="tr-name">${u.name}</div>
        <div class="tr-sub">${nf(t.totalSteps)} шагов · ${t.totalWorkouts} тренировок · ${RestStreak.frozen(getTodayStr(), activeTeamMeta) || (pauseDatesFor(u.login).has(getTodayStr()) && !hasActivityOn(u.login, getTodayStr())) ? "❄️" : "🔥"}${s.current}</div>
      </div>
      <div class="tr-points">${nf(t.points)}</div>`;
    wrap.appendChild(row);
  });
}

// ---------- RENDER: ACHIEVEMENTS ----------
// Populates #badgeGrid on the dedicated Награды screen (see openAchievementsScreen).
// Called eagerly from renderProfile too, alongside renderTrophyCard, so the
// full list is already built the instant the trophy card is tapped — no
// flash of an empty grid while it opens.
function renderAchievements() {
  const list = computeAchievements(currentUser.login);
  const wrap = $("#badgeGrid");
  wrap.innerHTML = "";
  list.forEach((a) => {
    const el = document.createElement("div");
    el.className = "badge" + (a.unlocked ? " unlocked" : "");
    el.innerHTML = `
      <div class="badge-emoji">${a.emoji}</div>
      <div class="badge-name">${a.name}</div>
      <div class="badge-desc">${a.desc}</div>`;
    wrap.appendChild(el);
  });
}

// The clickable trophy tile in Профиль that opens the Награды screen —
// summarizes progress (X of Y unlocked) instead of showing every badge inline.
function renderTrophyCard() {
  const list = computeAchievements(currentUser.login);
  const total = list.length;
  const unlocked = list.filter((a) => a.unlocked).length;
  const pct = total ? Math.round((unlocked / total) * 100) : 0;
  $("#trophyCardTitle").textContent = unlocked === 0
    ? "Собери первую награду!"
    : unlocked === total
      ? "Все награды собраны! 🎉"
      : "Так держать!";
  $("#trophyCardSub").textContent = `Открыто ${unlocked} из ${total} наград`;
  $("#trophyCardFill").style.width = pct + "%";
}

// Full-screen Награды view, opened from the trophy card in Профиль — reuses
// the same top-level "screen" swap pattern as loginScreen/teamGateScreen
// (hide one .screen, show another), so the bottom nav (a child of
// #appScreen) hides along with it and reappears on the way back.
function openAchievementsScreen() {
  renderAchievements();
  $("#appScreen").hidden = true;
  $("#achievementsScreen").hidden = false;
}
function closeAchievementsScreen() {
  $("#achievementsScreen").hidden = true;
  $("#appScreen").hidden = false;
}

// ---------- RENDER: PROFILE ----------
const YEAR_REVIEW_YEAR = 2026;
let yearReviewRequest = 0;

function computeYearReview(teamEntries, year, today) {
  const entries = new Map();
  for (const team of teamEntries) {
    for (const [id, entry] of Object.entries(team || {})) {
      if (entry && !entries.has(id)) entries.set(id, entry);
    }
  }

  const activeDates = new Set();
  const dailySteps = new Map();
  const totals = { activeDays: 0, steps: 0, workouts: 0, minutes: 0, recordDay: null, longestWorkout: 0, workoutsByMonth: Array(12).fill(0),
    workoutsByDay: Array(7).fill(0), workoutTypes: new Map() };
  for (const entry of entries.values()) {
    if (typeof entry.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)
      || entry.date.slice(0, 4) !== String(year) || entry.date > today) continue;
    if (entry.type === "steps" && Number.isFinite(entry.steps) && entry.steps > 0) {
      totals.steps += entry.steps;
      dailySteps.set(entry.date, (dailySteps.get(entry.date) || 0) + entry.steps);
    } else if (entry.type === "workout" && Number.isFinite(entry.workoutMinutes) && entry.workoutMinutes > 0) {
      totals.workouts += 1;
      const workoutType = typeof entry.workoutType === "string" ? entry.workoutType.trim() : "";
      if (workoutType) totals.workoutTypes.set(workoutType, (totals.workoutTypes.get(workoutType) || 0) + 1);
      const month = Number(entry.date.slice(5, 7));
      if (month >= 1 && month <= 12) totals.workoutsByMonth[month - 1] += 1;
      const weekday = new Date(entry.date).getUTCDay();
      totals.workoutsByDay[(weekday + 6) % 7] += 1;
      totals.minutes += entry.workoutMinutes;
      totals.longestWorkout = Math.max(totals.longestWorkout, entry.workoutMinutes);
    } else {
      continue;
    }
    activeDates.add(entry.date);
  }

  totals.activeDays = activeDates.size;
  for (const [date, steps] of dailySteps) {
    const best = totals.recordDay;
    if (!best || steps > best.steps || (steps === best.steps && date < best.date)) {
      totals.recordDay = { date, steps };
    }
  }
  return totals;
}

function yearReviewTeamDays(joinedAt, today) {
  if (!Number.isFinite(joinedAt) || joinedAt <= 0) return null;
  const joined = new Date(joinedAt + pauseUtcOffset * 60000);
  if (!Number.isFinite(joined.getTime())) return null;
  const start = [joined.toISOString().slice(0, 10), `${YEAR_REVIEW_YEAR}-01-01`].sort().pop();
  const end = [today, `${YEAR_REVIEW_YEAR}-12-31`].sort()[0];
  const elapsedDays = (Date.parse(end) - Date.parse(start)) / 86400000;
  return Math.max(0, elapsedDays + 1);
}

function tallyYearReviewReactions(counts, feedReactions, login, now) {
  const offsetMs = pauseUtcOffset * 60000;
  const start = Date.UTC(YEAR_REVIEW_YEAR, 0, 1) - offsetMs;
  const end = Date.UTC(YEAR_REVIEW_YEAR + 1, 0, 1) - offsetMs;
  for (const byEmoji of Object.values(feedReactions || {})) {
    for (const [emoji, byLogin] of Object.entries(byEmoji || {})) {
      const timestamp = byLogin?.[login];
      if (Number.isFinite(timestamp) && timestamp >= start && timestamp < end && timestamp <= now) {
        counts.set(emoji, (counts.get(emoji) || 0) + 1);
      }
    }
  }
  return counts;
}

function yearReviewMessage(value, thresholds, messages) {
  const index = thresholds.findIndex((threshold) => value < threshold);
  return messages[index < 0 ? messages.length - 1 : index];
}

function yearReviewStepsMessage(steps) {
  if (!steps) return "В этом году в ленте шагомера тихо. Интересно, куда захочется пойти в первый раз.";
  const meters = steps * 0.7;
  const distance = meters < 1000 ? `${nf(Math.round(meters))} м`
    : `${nf(Math.round(meters / 100) / 10)} км`;
  const marathons = Math.round(meters / 42195 * 10) / 10;
  const marathonWord = Number.isInteger(marathons) ? pluralRu(marathons, "марафон", "марафона", "марафонов") : "марафона";
  const comparison = yearReviewMessage(meters, [400, 5000, 42195], [
    "Даже короткая прогулка может стать хорошим поводом выдохнуть.",
    `Представьте стадион. На эти шаги набралось примерно ${nf(Math.round(meters / 400))} ${pluralRu(Math.round(meters / 400), "круг", "круга", "кругов")}.`,
    `Это как ${nf(Math.floor(meters / 5000))} ${pluralRu(Math.floor(meters / 5000), "длинная прогулка", "длинные прогулки", "длинных прогулок")} по 5 км. Из тех, когда можно взять кофе и пойти куда глаза глядят.`,
    `Если выложить все шаги в одну дорожку, получится примерно ${nf(marathons)} ${marathonWord}. Вот уж действительно «пойду пройдусь».`
  ]);
  return `Примерно ${distance} при длине шага 70 см. ${comparison}`;
}

const yearReviewMonthNames = new Intl.DateTimeFormat("ru-RU", { month: "long", timeZone: "UTC" });
const yearReviewMonthLabels = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

function renderYearReviewMonthChart(monthCounts, peak) {
  const chart = document.createElement("ol");
  chart.className = "year-review-months-chart";
  chart.setAttribute("aria-label", "Тренировки по месяцам 2026 года");
  chart.style.setProperty("--active-month-count", monthCounts.filter((workouts) => workouts > 0).length);
  monthCounts.forEach((workouts, index) => {
    if (workouts === 0) return;
    const month = yearReviewMonthNames.format(Date.UTC(YEAR_REVIEW_YEAR, index, 1));
    const label = `${month}: ${nf(workouts)} ${pluralRu(workouts, "тренировка", "тренировки", "тренировок")}`;
    const item = document.createElement("li");
    item.setAttribute("aria-label", label);
    item.title = label;
    const track = document.createElement("span");
    track.className = "year-review-month-track";
    const bar = document.createElement("span");
    bar.className = "year-review-month-bar";
    if (workouts === peak) bar.classList.add("peak");
    bar.style.height = `${workouts / peak * 100}%`;
    track.append(bar);
    const caption = document.createElement("span");
    caption.textContent = yearReviewMonthLabels[index];
    const count = document.createElement("span");
    count.className = "year-review-month-count";
    count.textContent = nf(workouts);
    item.style.setProperty("--month-delay", chart.children.length * 75 + "ms");
    item.append(track, count, caption);
    chart.append(item);
  });
  return chart;
}

function renderYearReviewTeamAvatars(members) {
  const roster = document.createElement("ul");
  roster.className = "year-review-team-roster";
  roster.setAttribute("aria-label", "Участники команды");
  for (const member of members) {
    const item = document.createElement("li");
    const avatar = document.createElement("span");
    avatar.className = "avatar year-review-team-avatar";
    avatar.style.background = gradCss(member.avatarGradient);
    const image = document.createElement("img");
    image.className = "avatar-icon-img";
    image.src = avatarSrc(member.avatar);
    image.alt = "";
    avatar.append(image);
    const name = document.createElement("span");
    name.className = "year-review-team-name";
    name.textContent = member.name || member.login;
    item.append(avatar, name);
    item.style.setProperty("--entry-delay", Math.min(roster.children.length, 6) * 170 + "ms");
    roster.append(item);
  }
  return roster;
}

function yearReviewFavoriteWorkout(workoutTypes) {
  const count = Math.max(0, ...workoutTypes.values());
  if (!count) return null;
  const types = [...workoutTypes]
    .filter(([, times]) => times === count)
    .map(([type]) => type)
    .sort((a, b) => a.localeCompare(b, "ru"));
  const tied = types.length > 1;
  const name = new Intl.ListFormat("ru", { type: "conjunction" }).format(types);
  const detail = `${tied ? "По " : ""}${nf(count)} ${pluralRu(count, "раз", "раза", "раз")}`;
  const message = tied
    ? "В вашем расписании им одинаково везло. Интересно, что бы вы выбрали, если бы сегодня было время только на одну тренировку?"
    : yearReviewMessage(count, [2, 6, 15], [
      "У этой тренировки пока одно появление в вашем году. Может, оно запомнилось лучше, чем кажется.",
      "Вы возвращались к ней снова. Вспомните, что нравилось больше всего — сам процесс или чувство после?",
      "Похоже, решение «чем сегодня заняться?» иногда принималось само собой.",
      "Если бы у вашего спортивного года был любимый маршрут, он бы точно вёл сюда."
    ]);
  return [tied ? "Любимые тренировки" : "Любимая тренировка", name, detail, "year-review-favorite", message];
}

function reviewPhotos(feed, login, now, teamId) {
  const offset = pauseUtcOffset * 60000;
  const start = Date.UTC(YEAR_REVIEW_YEAR, 0, 1) - offset;
  const end = Date.UTC(YEAR_REVIEW_YEAR + 1, 0, 1) - offset;
  return Object.entries(feed || {}).filter(([, post]) =>
    post?.login === login && (post.hasPhoto || post.photoData) &&
    post.ts >= start && post.ts < end && post.ts <= now
  ).map(([id, post]) => ({ id, teamId, ts: post.ts, data: post.photoData }));
}

function createReviewCollage(photos) {
  const album = document.createElement("div");
  album.className = "review-album";
  const collage = document.createElement("div");
  collage.className = "review-collage";
  const controls = document.createElement("div");
  controls.className = "review-photo-controls";
  controls.hidden = true;
  album.append(collage, controls);

  const sorted = [...photos].sort((a, b) => a.ts - b.ts);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let paused = reduced.matches;
  let timer;
  let loading = false;
  let cursor = 0;
  let slot = 0;

  const pause = document.createElement("button");
  const next = document.createElement("button");
  pause.type = next.type = "button";
  pause.textContent = paused ? "Продолжить" : "Пауза";
  next.textContent = "Следующее фото →";
  controls.append(pause, next);

  function active() {
    return album.isConnected && album.closest(".story-active") && !album.closest("[hidden]");
  }

  function schedule() {
    clearTimeout(timer);
    if (!active() || paused || controls.hidden || loading) return;
    timer = setTimeout(() => {
      if (!active()) return;
      if (document.hidden || !$("#photoLightbox").hidden) schedule();
      else advance();
    }, 3500);
  }

  async function advance() {
    if (loading || !active()) return;
    clearTimeout(timer);
    loading = true;
    next.disabled = true;
    if (!collage.childElementCount) collage.setAttribute("aria-busy", "true");
    try {
      while (active() && sorted.length > collage.childElementCount) {
        cursor %= sorted.length;
        const photo = sorted[cursor];
        const image = new Image();
        try {
          if (photo.data) image.src = photo.data;
          else await loadPostPhoto(photo.id, image, photo.teamId);
          if (!image.src) throw new Error("Снимок недоступен");
          await image.decode();
        } catch {
          sorted.splice(cursor, 1);
          continue;
        }
        if (!active()) return;
        if (collage.childElementCount && !$("#photoLightbox").hidden) return;
        cursor += 1;
        const date = new Date(photo.ts + pauseUtcOffset * 60000);
        const caption = date.toLocaleDateString("ru-RU", { day: "numeric", month: "long", timeZone: "UTC" });
        image.alt = "";
        image.draggable = false;
        const existing = collage.children[slot];
        const frame = existing || document.createElement("button");
        frame.type = "button";
        frame.className = "review-print";
        frame.setAttribute("aria-label", "Открыть фотографию за " + caption);
        frame.onclick = () => openPhotoLightbox(image.src);
        const previous = frame.querySelector("img");
        frame.replaceChildren(image, caption);
        if (!existing) collage.append(frame);
        else if (!reduced.matches) {
          previous.className = "review-outgoing";
          frame.append(previous);
          const fade = previous.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 950, easing: "ease-in-out", fill: "forwards" });
          fade.onfinish = () => previous.remove();
        }
        slot = (slot + 1) % 3;
        if (collage.childElementCount === 3) break;
      }
    } finally {
      loading = false;
      next.disabled = false;
      collage.removeAttribute("aria-busy");
      controls.hidden = sorted.length <= 3;
      collage.hidden = !sorted.length;
      schedule();
    }
  }

  pause.onclick = () => {
    paused = !paused;
    pause.textContent = paused ? "Продолжить" : "Пауза";
    schedule();
  };
  next.onclick = advance;
  collage.addEventListener("show-photos", () => {
    if (collage.childElementCount < 3) advance();
    else schedule();
  });
  return album;
}

function reviewWeekdayCard(counts) {
  const names = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
  const peak = Math.max(...counts);
  const leaders = names.filter((name, i) => counts[i] === peak);
  const tied = leaders.length > 1;
  const title = tied ? "Любимые дни недели" : "Любимый день недели";
  const value = leaders.length === 7 ? "Вся неделя" : new Intl.ListFormat("ru").format(leaders);
  const unit = pluralRu(peak, "тренировка", "тренировки", "тренировок");
  const detail = tied ? `В каждый из этих дней — ${nf(peak)} ${unit}` : `${nf(peak)} ${unit}`;
  const lines = [
    "«Начну с понедельника». А вы и правда начали!",
    "Понедельник можно оставить для раскачки. Во вторник у вас уже свои планы.",
    "Середина недели, а у вас как раз второе дыхание.",
    "У кого-то в четверг маленькая пятница. У вас — большая тренировка.",
    "Пятничные планы? Кажется, спортивная сумка уже у двери.",
    "Вот за что мы любим субботу. Можно и потренироваться, и успеть на поздний завтрак.",
    "Пока кто-то ждёт понедельника, у вас тренировка уже позади."
  ];
  const message = tied ? "В календаре ничья. Какой день оставим для тренировки на следующей неделе?"
    : lines[counts.indexOf(peak)];
  return [title, value, detail, "year-review-weekday", message];
}

const yearReviewMedalSymbols = {
  "year-review-time": "◷",
  "year-review-weekday": "☀︎",
  "year-review-photos": "◎",
  "year-review-days": "✦",
  "year-review-month": "▥",
  "year-review-steps": "➚",
  "year-review-workouts": "ϟ",
  "year-review-favorite": "✷",
  "year-review-record": "◆",
  "year-review-reactions": "♥",
  "year-review-team": "∞"
};

function renderYearReviewMedal(variant) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "year-review-medal";
  button.setAttribute("aria-label", "Показать оборот медали");
  const medal = document.createElement("span");
  medal.className = "year-review-medal-object";
  medal.setAttribute("aria-hidden", "true");
  const front = document.createElement("span");
  front.className = "year-review-medal-face year-review-medal-front";
  front.textContent = yearReviewMedalSymbols[variant];
  const back = document.createElement("span");
  back.className = "year-review-medal-face year-review-medal-back";
  back.textContent = String(YEAR_REVIEW_YEAR);
  medal.append(front, back);
  button.append(medal);
  button.addEventListener("click", () => {
    const flipped = button.classList.toggle("flipped");
    button.setAttribute("aria-label", flipped ? "Показать лицевую сторону медали" : "Показать оборот медали");
  });
  return button;
}

function renderYearReviewCards(totals, reactionCounts, team, photos) {
  const photoCount = photos?.length ?? null;
  const record = totals.recordDay;
  const cards = totals.activeDays ? [
    ["Активные дни", nf(totals.activeDays), null, "year-review-days",
      yearReviewMessage(totals.activeDays, [15, 60, 120], [
        "Вспомните один из этих дней. Может, это была прогулка, после которой домой вернулись с совсем другим настроением.",
        "Среди всех дел года были дни, в которых нашлось место для движения. Хорошо, что это время досталось вам.",
        "Любопытно, какой из этих дней вам хотелось бы прожить ещё раз. Может, тот, в который было лень начинать, а потом не хотелось заканчивать.",
        "Хочется дать вам пять. За эти дни, за все «ещё чуть-чуть» и за то, сколько раз вы снова выходили на старт."
      ])],
    ["Шаги", nf(totals.steps), null, "year-review-steps", yearReviewStepsMessage(totals.steps)],
    ["Тренировки", nf(totals.workouts), null, "year-review-workouts",
      yearReviewMessage(totals.workouts, [1, 10, 40, 100], [
        "Тренировок в журнале нет. Зато прогулки уже стали частью вашей истории этого года.",
        "Есть особенное чувство после тренировки, на которую всё-таки нашлось время. Хорошо бы запомнить его.",
        "В какой-то момент «надо бы потренироваться» сменилось на «сегодня у меня тренировка». Вот это приятно видеть.",
        "Вы машина! Хотя машине всё равно, какая песня играет на последнем подходе. У вас наверняка есть любимая.",
        "Кажется, спортивная форма в этом году чаще сушилась, чем лежала в шкафу. Снимаем шляпу."
      ])],
    record
      ? ["Рекорд по шагам", nf(record.steps), record.date.slice(5).split("-").reverse().join("."), "year-review-record",
        yearReviewMessage(record.steps, [5000, 10000, 20000], [
          "Интересно, куда вы шли в этот день. Обычный маршрут? Или ноги сами понесли дальше?",
          "Если вспомните, где были в этот день, сохраните маршрут. У него теперь есть маленькая история.",
          "Интересно, заметили ли вы тогда, сколько прошли. Иногда понимаешь это только дома, когда наконец снимаешь обувь.",
          "На месте ваших кроссовок мы бы попросили выходной."
        ])]
      : ["Самая долгая тренировка", `${nf(totals.longestWorkout)} мин`, null, "year-review-record",
        yearReviewMessage(totals.longestWorkout, [20, 45, 75], [
          "У этой тренировки теперь есть своё место в истории года. Помните, чем она закончилась?",
          "Интересно, хотелось ли в тот день закончить раньше. Если да, тем приятнее теперь увидеть эту цифру.",
          "У каждой длинной тренировки есть момент, когда время вдруг перестаёт тянуться. Может, в этот день он тоже был.",
          "За эту тренировку можно отдельно пожать себе руку. Желательно уже сидя."
        ])]
  ] : [];
  const months = totals.workoutsByMonth;
  const peak = Math.max(...months);
  if (peak > 0) {
    const peakMonths = months.flatMap((workouts, index) => workouts === peak ? [index] : []);
    const monthName = yearReviewMonthNames.format(Date.UTC(YEAR_REVIEW_YEAR, peakMonths[0], 1));
    const tied = peakMonths.length > 1;
    const monthTitle = tied ? "Месяцы на равных" : monthName[0].toUpperCase() + monthName.slice(1);
    const message = tied
      ? "Сразу несколько месяцев вышли в лидеры. Помните, какая тренировка тогда особенно зашла?"
      : yearReviewMessage(peak, [4, 8, 15], [
        "Вот в каком месяце вы чаще всего находили время на тренировку. Какая из них запомнилась?",
        "В этом месяце у спортивной сумки явно было много дел.",
        "Вот когда вы поймали тренировочный ритм. Может, тогда и появилась любимая тренировка?",
        "Похоже, в этом месяце спортивная форма едва успевала высохнуть."
      ]);
    const unit = tied ? pluralRu(peak, "тренировке", "тренировки", "тренировок")
      : pluralRu(peak, "тренировка", "тренировки", "тренировок");
    const detail = `${tied ? "По " : ""}${nf(peak)} ${unit}`;
    cards.splice(1, 0, ["Больше всего тренировок", monthTitle, detail, "year-review-month", message]);
  }
  if (totals.workouts) {
    const hours = Math.floor(totals.minutes / 60);
    const minutes = totals.minutes % 60;
    const duration = [hours && `${nf(hours)} ч`, minutes && `${minutes} мин`].filter(Boolean).join(" ");
    const timeCard = ["Время на тренировках", duration, null, "year-review-time",
      yearReviewMessage(hours, [1, 10, 24], [
        "Даже в самом плотном расписании нашлось несколько минут для себя.",
        "Сложили все «у меня есть полчасика». Смотрите, сколько времени набралось!",
        "Если поставить все тренировки подряд, на титрах уже точно захочется потянуться.",
        "Представьте целые сутки в движении. А вы успели столько за год, ещё и с перерывами на кофе."
      ])];
    const favorite = yearReviewFavoriteWorkout(totals.workoutTypes);
    const workoutIndex = cards.findIndex(([, , , variant]) => variant === "year-review-workouts");
    const extra = [timeCard, favorite, reviewWeekdayCard(totals.workoutsByDay)].filter(Boolean);
    cards.splice(workoutIndex + 1, 0, ...extra);
  }
  const breakdown = reactionCounts
    ? [...reactionCounts].sort(([emojiA, countA], [emojiB, countB]) =>
      countB - countA || emojiA.localeCompare(emojiB))
    : [];
  const reactionTotal = breakdown.reduce((total, [, count]) => total + count, 0);
  cards.push(["Реакции в ленте", reactionCounts === null ? "—" : nf(reactionTotal),
    reactionCounts === null ? "Не удалось загрузить реакции" : "Ваши реакции за 2026 год",
    "year-review-reactions",
    reactionCounts && yearReviewMessage(reactionTotal, [1, 10, 30, 75], [
      "В этот раз реакции остались за кадром. Может, уже завтра кому-то достанется первое ваше сердечко.",
      "Одно маленькое эмодзи иногда значит целое «Я вижу, как ты стараешься».",
      "За этими эмодзи целая переписка без слов. Где-то «круто!», где-то «держись», где-то «я тоже так хочу».",
      "Представьте, что вы выложили тренировку, а под ней уже чей-то огонёк. Вот этим человеком для друзей были вы.",
      "У вас, кажется, есть особый дар замечать чужие маленькие победы. Как хорошо, когда в команде есть такой человек."
    ])]);
  cards.push(["Фотографии за год", photoCount === null ? "—" : nf(photoCount),
    photoCount === null ? "Не удалось загрузить публикации" : "Ваши публикации с фото в ленте",
    "year-review-photos", photoCount === null ? null : yearReviewMessage(photoCount, [1, 2, 12, 40], [
      "В этом году всё самое интересное осталось за кадром.",
      "Один кадр на весь год. Помните, чем тогда захотелось поделиться?",
      "Иногда проще отправить фото, чем объяснять, какой красивый сегодня был закат.",
      "Уже целый альбом! Какой снимок вы бы выбрали для обложки?",
      "Кажется, у команды есть свой фотокорреспондент. Спасибо, что ловите эти моменты!"
    ])]);
  if (team) {
    const duration = team.days === null
      ? "Дата вступления неизвестна"
      : `${nf(team.days)} ${daysWord(team.days)} вместе в ${YEAR_REVIEW_YEAR} году`;
    const message = team.days === null ? "У команды тоже есть свои истории. Вспомните момент, когда вам особенно хотелось сказать «как здорово, что мы вместе»."
      : yearReviewMessage(team.days, [1, 30, 90, 180], [
        "В 2026 году у этой команды ещё нет общих дней. Будет интересно узнать, с чего начнётся ваша история.",
        "Самое начало. Впереди ещё тот самый момент, когда кто-то напишет «Ну что, ещё кружок?» и все согласятся.",
        "Когда рядом есть кому написать «Я сегодня всё-таки выбрался на прогулку», даже обычная прогулка становится немного важнее.",
        "Команда мечты — это когда у одного закончился запал, а у другого как раз нашлось лишнее «давай, я с тобой».",
        "За столько дней наверняка набралось много мелочей, про которые знаете только вы. Вот из них и складывается ваше «мы»."
      ]);
    const originalTeam = team.id === "turkey-2026";
    cards.push([
      "Ваша команда",
      team.name,
      duration,
      "year-review-team",
      originalTeam ? "Вместе мы прошли два марафона!" : message
    ]);
  }

  const container = $("#yearReviewCards");
  container.replaceChildren(...cards.map(([label, value, detail, variant, message]) => {
    const card = document.createElement("section");
    card.className = "year-review-metric";
    if (variant) card.classList.add(variant);
    const title = document.createElement("h3");
    title.className = "year-review-label";
    title.textContent = label;
    const content = document.createElement("div");
    content.className = "year-review-content";
    const metric = document.createElement("div");
    metric.className = "year-review-value";
    metric.textContent = value;
    if (variant === "year-review-steps") {
      metric.dataset.steps = totals.steps;
      metric.style.setProperty("--steps-fit", `${145 / value.length}cqw`);
    }
    const header = document.createElement("div");
    header.className = "year-review-metric-heading";
    header.append(title);
    if (yearReviewMedalSymbols[variant]) header.append(renderYearReviewMedal(variant));
    content.append(header, metric);
    if (detail) {
      const caption = document.createElement("div");
      caption.className = "year-review-caption";
      caption.textContent = detail;
      content.append(caption);
    }
    if (variant === "year-review-photos" && photoCount) content.append(createReviewCollage(photos));
    if (variant === "year-review-month") content.append(renderYearReviewMonthChart(months, peak));
    if (variant === "year-review-reactions" && breakdown.length) {
      const list = document.createElement("ul");
      list.className = "year-review-reaction-list";
      list.setAttribute("aria-label", "Количество по эмодзи");
      for (const [emoji, count] of breakdown) {
        const item = document.createElement("li");
        item.style.setProperty("--entry-delay", Math.min(list.children.length, 6) * 150 + "ms");
        item.textContent = `${emoji} ${nf(count)}`;
        list.append(item);
      }
      content.append(list);
    }
    if (message) {
      const copy = document.createElement("p");
      copy.className = "year-review-message";
      copy.textContent = message;
      content.append(copy);
    }
    if (variant === "year-review-team" && team.members?.length) {
      content.append(renderYearReviewTeamAvatars(team.members));
    }
    card.append(content);
    return card;
  }));
  $("#yearReviewProgress").replaceChildren(...cards.map(() => document.createElement("span")));
  $("#yearReviewPosition").textContent = "";
  $("#yearReviewCarousel").hidden = false;
  container.scrollLeft = 0;
  updateYearReviewPosition();
}

function updateYearReviewPosition() {
  const slides = $("#yearReviewCards");
  const count = slides.children.length;
  if (!count || !slides.clientWidth) return;
  const index = Math.max(0, Math.min(count - 1, Math.round(slides.scrollLeft / slides.clientWidth)));
  const position = `${index + 1} / ${count}`;
  if ($("#yearReviewPosition").textContent === position) return;
  $("#yearReviewPosition").textContent = position;
  Array.from(slides.children).forEach((card, i) => {
    card.classList.toggle("story-active", i === index);
  });
  slides.children[index].querySelector(".review-collage")?.dispatchEvent(new Event("show-photos"));
  animateReviewSteps(slides.children[index]);
  Array.from($("#yearReviewProgress").children).forEach((segment, i) => {
    segment.classList.toggle("seen", i < index);
    segment.classList.toggle("current", i === index);
  });
  $("#yearReviewPrev").setAttribute("aria-disabled", String(index === 0));
  $("#yearReviewNext").setAttribute("aria-disabled", String(index === count - 1));
}

let reviewCounterFrame = 0;
let reviewCounterMetric = null;

function animateReviewSteps(card) {
  cancelAnimationFrame(reviewCounterFrame);
  if (reviewCounterMetric) reviewCounterMetric.textContent = nf(reviewCounterMetric.dataset.steps);
  const metric = card.querySelector("[data-steps]");
  reviewCounterMetric = metric;
  if (!metric) return;
  const total = Number(metric.dataset.steps);
  metric.textContent = nf(total);
  if (!total || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const start = performance.now();
  function tick(now) {
    if (!metric.isConnected) return;
    const progress = Math.min(1, Math.max(0, now - start) / 1900);
    metric.textContent = nf(Math.round(total * progress * progress * (3 - 2 * progress)));
    if (progress < 1) reviewCounterFrame = requestAnimationFrame(tick);
  }
  tick(start);
}

function replayYearReviewSlide(event) {
  const card = event.target.closest(".story-active");
  if (!card || event.target.closest("button") || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (window.getSelection()?.toString()) return;
  card.classList.remove("story-active");
  // Commit the reset so tapping the same slide restarts its entrance.
  void card.offsetWidth;
  card.classList.add("story-active");
  animateReviewSteps(card);
}

function moveYearReviewSlide(direction) {
  const slides = $("#yearReviewCards");
  if (!slides.clientWidth) return;
  const index = Math.round(slides.scrollLeft / slides.clientWidth);
  const next = Math.max(0, Math.min(slides.children.length - 1, index + direction));
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  slides.scrollTo({ left: next * slides.clientWidth, behavior: reducedMotion ? "auto" : "smooth" });
}

function openYearReview() {
  $("#appScreen").hidden = true;
  $("#yearReviewScreen").hidden = false;
  window.scrollTo(0, 0);
  $("#yearReviewBack").focus({ preventScroll: true });
  loadYearReview();
}

function closeYearReview() {
  yearReviewRequest += 1;
  $("#yearReviewScreen").hidden = true;
  $("#appScreen").hidden = false;
  $("#yearReviewOpen").focus();
}

async function loadYearReview() {
  const request = ++yearReviewRequest;
  if ($("#yearReviewScreen").hidden || !currentUser) return;

  const status = $("#yearReviewStatus");
  $("#yearReviewCarousel").hidden = true;
  $("#yearReviewNote").hidden = true;
  $("#yearReviewRetry").hidden = true;
  status.textContent = "Собираем итоги…";

  const uid = useCloud ? firebase.auth().currentUser?.uid : null;
  try {
    let teamEntries = [activities[currentUser.login]];
    let team = null;
    const now = Date.now();
    const today = getTodayStr();
    let reviewPictures = reviewPhotos(posts, currentUser.login, now, activeTeamId);
    let reactionCounts = tallyYearReviewReactions(new Map(), reactions, currentUser.login, now);
    if (uid) {
      const currentTeamId = activeTeamId;
      const teamName = activeTeamMeta.name || "Команда";
      const memberships = await readTeamMemberships(uid);
      const membership = memberships.find(({ teamId }) => teamId === currentTeamId);
      const [entries, joinedAt, combinedReactions, photos] = await Promise.all([
        Promise.all(memberships.map(async ({ teamId, login }) => {
          const snap = await db.ref(`teams/${teamId}/activities/${login}`).once("value");
          return snap.val();
        })),
        membership
          ? db.ref(`teams/${currentTeamId}/members/${membership.login}/joinedAt`).once("value")
            .then((snap) => snap.val())
            .catch((error) => {
              console.warn("Не удалось загрузить дату вступления в команду:", error);
              return null;
            })
          : null,
        Promise.all(memberships.map(async ({ teamId, login }) => {
          const snap = await db.ref(`teams/${teamId}/reactions`).once("value");
          return { feedReactions: snap.val(), login };
        })).then((feeds) => {
          const counts = new Map();
          for (const { feedReactions, login } of feeds) {
            tallyYearReviewReactions(counts, feedReactions, login, now);
          }
          return counts;
        })
          .catch((error) => {
            console.warn("Не удалось загрузить реакции для итогов года:", error);
            return null;
          }),
        Promise.all(memberships.map(async ({ teamId, login }) => {
          const snap = await db.ref(`teams/${teamId}/posts`).once("value");
          return reviewPhotos(snap.val(), login, now, teamId);
        })).then(groups => groups.flat())
          .catch(error => {
            console.warn("Не удалось загрузить публикации:", error);
            return null;
          })
      ]);
      reviewPictures = photos;
      teamEntries = entries;
      reactionCounts = combinedReactions;
      if (membership) team = {
        id: currentTeamId,
        name: teamName,
        days: yearReviewTeamDays(joinedAt, today),
        members: USERS
      };
    }
    if (request !== yearReviewRequest || $("#yearReviewScreen").hidden) return;
    const totals = computeYearReview(teamEntries, YEAR_REVIEW_YEAR, today);
    status.textContent = totals.activeDays ? "" : "За 2026 год пока нет записей о шагах и тренировках.";
    renderYearReviewCards(totals, reactionCounts, team, reviewPictures);
    $("#yearReviewRetry").hidden = reactionCounts !== null && reviewPictures !== null;
    $("#yearReviewNote").hidden = !uid || !totals.activeDays;
  } catch (error) {
    if (request !== yearReviewRequest || $("#yearReviewScreen").hidden) return;
    console.warn("Не удалось загрузить итоги года:", error);
    status.textContent = "Не удалось загрузить итоги по всем командам.";
    $("#yearReviewRetry").hidden = false;
  }
}

function renderProfile() {
  $("#profileAvatarImg").src = avatarSrc(currentUser.avatar);
  $("#profileAvatar").style.background = gradCss(currentUser.avatarGradient);
  $("#profileName").textContent = currentUser.name;
  $("#profileLogin").textContent = "@" + (currentUser.nickname || currentUser.login);
  $("#profileGoal").textContent = `цель: ${nf(currentUser.dailyGoal || DAILY_STEP_GOAL)} шагов/день`;
  $("#teamNameLabel").textContent = activeTeamMeta.name || "Команда";
  $("#teamInviteCode").textContent = activeTeamMeta.inviteCode || "——————";
  const badge = $("#syncBadge");
  badge.textContent = useCloud ? "☁️ Синхронизировано с командой" : "📱 Только на этом устройстве";
  badge.classList.toggle("cloud", useCloud);
  // Lifetime, not team-scoped — these numbers belong to the person, so they
  // must not drop back to zero just because they switched teams or left one
  // (see computeLifetimeStats).
  const lifetime = computeLifetimeStats(currentUser.login);
  $("#statTotalSteps").textContent = nf(lifetime.totalSteps);
  $("#statWorkouts").textContent = lifetime.totalWorkouts;
  $("#statBestStreak").textContent = lifetime.bestStreak;
  $("#statPoints").textContent = nf(lifetime.points);
  renderTrophyCard();
  renderAchievements(); // pre-populates #badgeGrid on the Награды screen (see openAchievementsScreen)
  renderWeeklyDigest();
  renderTripHistory();
}

// Team-wide "итоги недели" card: who walked the most during the last full
// calendar week (Monday through Sunday — see getLastFullWeekDates) and the
// single most notable (longest) workout logged during it. Pure
// read/aggregate over already-synced `activities` — no new Firebase node
// needed.
function renderWeeklyDigest() {
  // The most recently COMPLETED calendar week, not the one still in
  // progress — see getLastFullWeekDates doc comment for why (also why this
  // differs from getLastNDates/weekOverWeekTotals used elsewhere).
  const dates = getLastFullWeekDates(new Date());
  const shortDate = (ds) => { const [, m, d] = ds.split("-"); return `${d}.${m}`; };
  $("#weeklyDigestRange").textContent = `${shortDate(dates[0])} – ${shortDate(dates[dates.length - 1])}`;

  const leaders = USERS
    .map((u) => {
      const agg = dailyAggregates(u.login);
      const steps = dates.reduce((sum, ds) => sum + (agg[ds] ? agg[ds].steps : 0), 0);
      return { u, steps };
    })
    .sort((a, b) => b.steps - a.steps);

  const leadersWrap = $("#weeklyDigestLeaders");
  if (!leaders.some((l) => l.steps > 0)) {
    leadersWrap.innerHTML = `<div class="wd-empty">На прошлой неделе не было записей 🤷</div>`;
  } else {
    const medals = ["🥇", "🥈", "🥉"];
    leadersWrap.innerHTML = leaders.map((l, i) => `
      <div class="wd-row">
        <span class="wd-rank">${medals[i] || (i + 1) + "."}</span>
        <div class="avatar" style="background:${gradCss(l.u.avatarGradient)}"><img class="avatar-icon-img" src="${avatarSrc(l.u.avatar)}" alt=""></div>
        <div class="wd-name">${escapeHtml(l.u.name)}</div>
        <div class="wd-steps">${nf(l.steps)}</div>
      </div>`).join("");
  }

  let bestWorkout = null;
  USERS.forEach((u) => {
    Object.values(activities[u.login] || {}).forEach((e) => {
      if (e.type !== "workout" || !dates.includes(e.date)) return;
      if (!bestWorkout || e.workoutMinutes > bestWorkout.minutes) {
        bestWorkout = { name: u.name, type: e.workoutType, minutes: e.workoutMinutes };
      }
    });
  });
  $("#weeklyDigestWorkout").textContent = bestWorkout
    ? `${bestWorkout.name} — ${bestWorkout.type}, ${bestWorkout.minutes} мин`
    : "На прошлой неделе не было тренировок";
}

// Archive of past closed goals — newest first. Each entry is the frozen
// summary written by closeActiveGoal(), so it reflects the team roster and
// numbers exactly as they stood when that goal wrapped up.
// Renders from personalGoals (this account's own permanent archive), not
// teamHistory (the currently active team's) — so it stays the same no
// matter which team is open right now, and keeps showing goals closed in
// teams this person has since left.
function renderTripHistory() {
  const wrap = $("#tripHistoryList");
  const empty = $("#tripHistoryEmpty");
  if (!wrap) return;
  const entries = Object.entries(personalGoals || {}).filter(([, h]) => !h.hidden).sort((a, b) => (b[1].closedAt || 0) - (a[1].closedAt || 0));
  if (!entries.length) {
    wrap.innerHTML = "";
    if (empty) empty.hidden = false;
    return;
  }
  if (empty) empty.hidden = true;
  const medals = ["🥇", "🥈", "🥉"];
  wrap.innerHTML = entries.map(([id, h]) => {
    const dateLabel = h.tripDate
      ? new Date(h.tripDate).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" })
      : "";
    const members = rankGoalMembers(h.summary)
      .map((m) => {
        // "Me" always resolves to my current avatar, even for a goal closed
        // in a team I've since left/switched away from; teammates only
        // resolve if this happens to be the team currently open.
        const u = m.login === h.myLogin ? currentUser : USERS.find((x) => x.login === m.login);
        const medal = medals[m.rank - 1];
        const rankClass = medal ? "trip-history-member-rank" : "trip-history-member-rank trip-history-member-rank-num";
        return `<li class="trip-history-member${m.rank === 1 ? " trip-history-member-top" : ""}">
          <span class="${rankClass}">${medal || m.rank}</span>
          <img class="trip-history-member-avatar" src="${avatarSrc(u ? u.avatar : "face1")}" alt="">
          <span class="trip-history-member-name">${m.name || ""}</span>
          <span class="trip-history-member-stat">${nf(m.totalSteps || 0)} шагов · ${nf(m.totalWorkoutMinutes || 0)} мин · ${nf(m.points || 0)} очков</span>
        </li>`;
      })
      .join("");
    return `<li class="trip-history-entry">
      <div class="trip-history-entry-head">
        <span class="trip-history-entry-emoji">${h.leftEarly ? "🚪" : "🏁"}</span>
        <div class="trip-history-entry-headtext">
          <div class="trip-history-entry-title">${h.name || "Поездка"}${h.leftEarly ? '<span class="trip-history-entry-tag">покинуто</span>' : ""}</div>
          ${dateLabel ? `<div class="trip-history-entry-date">${dateLabel}</div>` : ""}
        </div>
        <button class="trip-history-entry-hide" data-id="${id}" title="Скрыть из списка">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 7h14"/>
            <path d="M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7"/>
            <path d="M7 7l.8 12a1.6 1.6 0 0 0 1.6 1.5h5.2a1.6 1.6 0 0 0 1.6-1.5L17 7"/>
            <path d="M10.3 11v6M13.7 11v6"/>
          </svg>
        </button>
      </div>
      <ul class="trip-history-member-list">${members}</ul>
    </li>`;
  }).join("");
}

// Soft-hide only, on purpose: doesn't touch the underlying personalGoals
// snapshot, just marks it so renderTripHistory() skips it. Deleting the
// snapshot for real would silently shrink computeLifetimeStats (it sums
// exactly these snapshots for teams no longer actively joined — see the
// users/{uid}/completedGoals doc comment), which would look like the
// person's steps/streak/achievements randomly dropped. This only changes
// what shows up in the list.
function hidePersonalGoal(cycleId) {
  if (!personalGoals[cycleId]) return;
  if (!confirm("Скрыть эту цель из списка «Завершённые цели»? Статистика и награды за неё останутся как есть — изменится только этот список.")) return;
  personalGoals[cycleId].hidden = true;
  renderTripHistory();
  if (useCloud && firebase.auth().currentUser) {
    const uid = firebase.auth().currentUser.uid;
    db.ref(`users/${uid}/completedGoals/${cycleId}/hidden`).set(true);
  }
}

// ---------- ACTIVITY ADDING ----------
function addStepsEntry(steps, date, note) {
  const before = new Set(computeAchievements(currentUser.login).filter((a) => a.unlocked).map((a) => a.id));
  const id = randomId();
  const entry = { id, date: date || getTodayStr(), type: "steps", steps, points: pointsForSteps(steps), note: note || null, ts: Date.now() };
  if (!activities[currentUser.login]) activities[currentUser.login] = {};
  activities[currentUser.login][id] = entry;
  if (useCloud) { saveActivityWithPauseRefund(id, entry); mirrorEntryToOtherTeams(id, entry); }
  else persistLocal();
  if (!useCloud) refundPauseForActivity(entry.date);
  afterAdd("steps", before);
}
function addWorkoutEntry(type, minutes, calories, date, note) {
  const before = new Set(computeAchievements(currentUser.login).filter((a) => a.unlocked).map((a) => a.id));
  const id = randomId();
  const entry = { id, date: date || getTodayStr(), type: "workout", workoutType: type, workoutMinutes: minutes, workoutCalories: calories || null, points: pointsForWorkout(minutes, type), note: note || null, ts: Date.now() };
  if (!activities[currentUser.login]) activities[currentUser.login] = {};
  activities[currentUser.login][id] = entry;
  if (useCloud) { saveActivityWithPauseRefund(id, entry); mirrorEntryToOtherTeams(id, entry); }
  else persistLocal();
  if (!useCloud) refundPauseForActivity(entry.date);
  afterAdd("workout", before);
}

function afterAdd(kind, beforeUnlocked) {
  const after = computeAchievements(currentUser.login).filter((a) => a.unlocked);
  const newlyUnlocked = after.find((a) => !beforeUnlocked.has(a.id));
  if (newlyUnlocked) {
    showToast(newlyUnlocked.emoji, `Новое достижение: «${newlyUnlocked.name}»!`);
  } else {
    const msg = kind === "steps" ? pick(MOTIVATION_STEPS) : pick(MOTIVATION_WORKOUT);
    showToast(kind === "steps" ? "🚶" : "🏋️", msg);
  }
  renderHome();
}

// ---------- CROSS-TEAM ACTIVITY SYNC ----------
// If the signed-in account belongs to more than one team, a single steps/
// workout entry logged while one team is active should count toward every
// team's goal, not just the currently open one — so it's mirrored as a
// full independent copy into each OTHER team's activities/{login}/{id}
// node. The entry id (randomId(), timestamp + random suffix) is reused as
// the key everywhere it's mirrored, which is what lets a later edit or
// delete find and update every copy by that same id, keeping all of them
// in sync. Each team still computes its own totals/points/streak the
// normal way (summing whatever is in its own activities node) — nothing
// else needs to change for a mirrored entry to count correctly there.
// Cloud-only: local demo mode has no concept of "other teams".
async function otherTeamMemberships() {
  if (!useCloud || !firebase.auth().currentUser) return [];
  const memberships = await readTeamMemberships(firebase.auth().currentUser.uid);
  return memberships.filter(({ teamId }) => teamId !== activeTeamId);
}

async function readTeamMemberships(uid) {
  const snap = await db.ref(`users/${uid}/memberships`).once("value");
  return Object.entries(snap.val() || {})
    .filter(([, membership]) => membership?.login)
    .map(([teamId, { login }]) => ({ teamId, login }));
}

// Writes the full entry object (as-is) into every other team the account
// belongs to — used for both creating a new entry and saving edits to an
// existing one, since either way every copy should end up identical.
async function mirrorEntryToOtherTeams(id, entry) {
  const others = await otherTeamMemberships();
  if (!others.length) return;
  const updates = {};
  others.forEach(({ teamId, login }) => { updates[`teams/${teamId}/activities/${login}/${id}`] = entry; });
  await db.ref().update(updates);
}

// Removes the entry (and any comments/reactions left on it) from every
// other team's copy, mirroring a delete the same way creates/edits are.
async function removeEntryFromOtherTeams(id) {
  const others = await otherTeamMemberships();
  if (!others.length) return;
  const updates = {};
  others.forEach(({ teamId, login }) => {
    updates[`teams/${teamId}/activities/${login}/${id}`] = null;
    updates[`teams/${teamId}/comments/${id}`] = null;
    updates[`teams/${teamId}/reactions/${id}`] = null;
  });
  await db.ref().update(updates);
}

// Refreshes otherTeamsLiveStats: for every OTHER team this account is
// still an active member of (still-open memberships, not left/closed
// ones — those are covered separately by the personalGoals snapshots),
// does a one-time read of that team's own activities/{login} and summarizes
// it exactly like a live totals computation would. Not a permanent
// listener (that would mean subscribing to every team someone's ever
// joined, all the time) — called after entering/switching teams and when
// opening the Профиль tab, which is frequent enough to stay accurate
// without the overhead. See computeLifetimeStats for how this is combined
// with the active team's own live totals and other teams' closed snapshots.
async function refreshOtherTeamsLiveStats() {
  const others = await otherTeamMemberships();
  if (!others.length) { otherTeamsLiveStats = {}; return; }
  const entries = await Promise.all(others.map(async ({ teamId, login }) => {
    const [snap, meta] = await Promise.all([
      db.ref(`teams/${teamId}/activities/${login}`).once("value"),
      db.ref(`teams/${teamId}/meta`).once("value")
    ]);
    return [teamId, summarizeActivityEntries(snap.val(), pauseDatesFor(currentUser.login), meta.val() || {})];
  }));
  const next = {};
  entries.forEach(([teamId, stats]) => { next[teamId] = stats; });
  otherTeamsLiveStats = next;
}

function showToast(emoji, text) {
  const t = $("#toast");
  $("#toastEmoji").textContent = emoji;
  $("#toastText").textContent = text;
  t.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3800);
}

// ---------- THEME ----------
// Device display preference, not account data — deliberately NOT synced
// through Firebase (each phone/browser keeps its own choice, same as most
// apps' light/dark toggle). Persisted to localStorage under the same key
// the inline <script> in index.html's <head> reads before first paint, so
// a returning person who picked "Светлая" never sees a flash of dark first.
function applyTheme(theme) {
  currentTheme = theme === "light" ? "light" : "dark";
  if (currentTheme === "light") document.documentElement.setAttribute("data-theme", "light");
  else document.documentElement.removeAttribute("data-theme");
  try { localStorage.setItem("tc_theme", currentTheme); } catch (e) {}
  document.querySelectorAll("#themeSegmented .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.themeChoice === currentTheme);
  });
}
// Picks up whatever the inline <head> script already applied (or the OS
// default if nothing was saved yet) — called once at boot so currentTheme
// and the segmented control agree with what's actually on screen.
function initTheme() {
  const saved = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  applyTheme(saved);
}

// ---------- MODALS ----------
function openModal(id) { $("#" + id).hidden = false; }
function closeModal(id) {
  $("#" + id).hidden = true;
  if (id === "pauseModal") $("#pauseForm").reset();
}

// Full-screen viewer for a feed post's photo, opened by clicking the (already
// loaded/uncropped-cached) thumbnail in the feed — the thumbnail itself uses
// object-fit:cover to fit the fixed-aspect card, which crops it, so this is
// the only place the full, un-cropped image is actually shown.
function openPhotoLightbox(src) {
  $("#photoLightboxImg").src = src;
  openModal("photoLightbox");
}
function closePhotoLightbox() {
  closeModal("photoLightbox");
  $("#photoLightboxImg").src = "";
}

// ---------- NAV ----------
function switchTab(tab) {
  currentTab = tab;
  document.querySelectorAll(".tab-panel").forEach((p) => (p.hidden = true));
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
  $(`#tab-${tab}`).hidden = false;
  document.querySelector(`.nav-btn[data-tab="${tab}"]`).classList.add("active");
  if (tab === "home") renderHome();
  if (tab === "feed") renderFeed();
  if (tab === "team") renderTeam();
  if (tab === "recipes") renderRecipes();
  if (tab === "profile") {
    renderProfile(); // also renders the Награды card inside it — see renderProfile
    // Refresh other-teams live totals on the way in too (not just on team
    // switch), so numbers stay fresh if activity was logged elsewhere
    // since the last refresh; re-render once resolved.
    refreshOtherTeamsLiveStats().then(() => { if (currentTab === "profile") renderProfile(); });
  }
}

// ---------- APP BOOT ----------
function showApp() {
  if (!useCloud && !pauseLoaded) {
    try { pauseCache = JSON.parse(localStorage.getItem("tc_streakPauses") || "{}"); } catch { pauseCache = {}; }
    pauseLoaded = true;
  }
  $("#profileSetupScreen").hidden = true;
  $("#loginScreen").hidden = true;
  $("#teamGateScreen").hidden = true;
  $("#appScreen").hidden = false;
  switchTab("home");
}

// Switches the Войти/Регистрация toggle on the login screen — shared by the
// tab buttons themselves and by "Назад" on the team-gate screen, which
// resets back to "Войти" for a clean slate.
function setAuthMode(mode) {
  authMode = mode;
  const registering = mode === "register";
  $("#authModeSegmented").querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  $("#nameField").hidden = true;
  $("#nameInput").required = false;
  $("#forgotPasswordBtn").hidden = registering; // resetting a password only makes sense once an account already exists
  $("#loginSubmitBtn").textContent = registering ? "Зарегистрироваться" : "Войти";
  $("#loginHint").textContent = registering
    ? "Придумайте пароль от 6 символов — аккаунт создастся автоматически."
    : "Введите email и пароль, которые вы уже использовали.";
  $("#loginError").hidden = true;
}

function wireEvents() {
  wirePauseEvents();
  $("#setupLogout").addEventListener("click", logout);
  $("#profileSetupForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!profileSetupAuth) return;
    const name = $("#setupName").value.trim();
    const nickname = $("#setupNickname").value.trim().toLowerCase();
    $("#setupNickname").value = nickname;
    const avatar = document.querySelector('input[name="setupAvatar"]:checked')?.value;
    const errors = profileInputErrors(name, nickname, avatar);
    for (const key of ["name", "nickname", "avatar"]) {
      const el = document.getElementById(`setup-${key}-error`);
      el.textContent = errors[key];
      el.hidden = !errors[key];
    }
    if (Object.values(errors).some(Boolean)) return;
    const { uid, email } = profileSetupAuth;
    const btn = $("#setupContinue");
    btn.disabled = true;
    $("#setupLogout").disabled = true;
    btn.textContent = "Сохраняем…";
    $("#setupError").hidden = true;
    try {
      await saveOnboardingProfile(uid, name, nickname, avatar);
      await enterTeam(uid, email, name);
      profileSetupAuth = null;
    } catch (error) {
      $("#profileSetupScreen").hidden = false;
      $("#setupError").textContent = error.message?.startsWith("Этот никнейм")
        ? error.message : "Не удалось сохранить или загрузить профиль. Проверьте соединение и попробуйте снова.";
      $("#setupError").hidden = false;
    } finally {
      btn.disabled = false;
      $("#setupLogout").disabled = false;
      btn.textContent = "Продолжить";
    }
  });
  $("#authModeSegmented").querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => setAuthMode(btn.dataset.mode));
  });

  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("#nameInput").value.trim();
    const email = $("#loginInput").value;
    const password = $("#passwordInput").value;
    const btn = $("#loginSubmitBtn");
    const registering = authMode === "register";
    btn.disabled = true;
    btn.textContent = registering ? "Регистрируем..." : "Входим...";
    authSubmitting = true;
    const result = await attemptLogin(email, password, authMode);
    btn.textContent = registering ? "Зарегистрироваться" : "Войти";
    if (!result.ok) {
      btn.disabled = false;
      authSubmitting = false;
      $("#loginError").textContent = result.error;
      $("#loginError").hidden = false;
      return;
    }
    $("#loginError").hidden = true;
    try {
      await enterTeam(result.uid, result.email, name);
    } catch (error) {
      $("#loginError").textContent = "Не удалось загрузить профиль. Попробуйте войти ещё раз.";
      $("#loginError").hidden = false;
    } finally { authSubmitting = false; btn.disabled = false; }
  });

  // Firebase Auth already stores/verifies passwords itself (see README —
  // "убирает пароли из файлов проекта"), so recovering a forgotten one is
  // just Firebase's own built-in reset-email flow: no server code of ours
  // involved, works the moment Email/Password sign-in is enabled in the
  // console (no extra setup). Reuses #loginError for failures, same
  // .hidden-toggle convention as the submit handler above.
  $("#forgotPasswordBtn").addEventListener("click", async () => {
    const email = $("#loginInput").value.trim().toLowerCase();
    const errEl = $("#loginError");
    if (!email) {
      errEl.textContent = "Сначала введите email в поле выше.";
      errEl.hidden = false;
      return;
    }
    if (!useCloud) {
      errEl.textContent = "Восстановление пароля доступно только при подключённом Firebase — см. README.";
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    const btn = $("#forgotPasswordBtn");
    btn.disabled = true;
    try {
      await firebase.auth().sendPasswordResetEmail(email);
      showToast("📧", "Письмо для сброса пароля отправлено — проверьте почту.");
    } catch (err) {
      // Some Firebase projects have "email enumeration protection" on, which
      // makes sendPasswordResetEmail silently succeed even for an unknown
      // address (privacy feature) — so auth/user-not-found may or may not
      // ever actually surface here depending on the project's settings;
      // both outcomes are handled gracefully either way.
      errEl.textContent = err.code === "auth/user-not-found"
        ? "С таким email аккаунта не нашли."
        : firebaseAuthErrorText(err);
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  $("#teamGateSegmented").querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("#teamGateSegmented").querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      const mode = btn.dataset.gate;
      $("#createTeamForm").hidden = mode !== "create";
      $("#joinTeamForm").hidden = mode !== "join";
    });
  });

  $("#createTeamForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!pendingAuth) return;
    const name = $("#teamNameInput").value.trim();
    const destination = $("#teamDestinationInput").value.trim();
    const tripDate = $("#teamTripDateInput").value;
    if (!name || !destination || !tripDate) return;
    const btn = $("#createTeamBtn");
    btn.disabled = true;
    btn.textContent = "Создаём...";
    try {
      const { teamId, login } = await createTeam(pendingAuth.uid, name, tripDate, pendingAuth.displayName || "Без имени", destination);
      $("#createTeamError").hidden = true;
      await activateTeam(teamId, login);
    } catch (err) {
      console.warn("Не удалось создать команду:", err);
      $("#createTeamError").textContent = "Не удалось создать команду. Проверьте соединение и попробуйте ещё раз.";
      $("#createTeamError").hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = "Создать команду";
    }
  });

  $("#joinTeamForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!pendingAuth) return;
    const code = $("#teamCodeInput").value.trim();
    if (!code) return;
    const btn = $("#joinTeamBtn");
    btn.disabled = true;
    btn.textContent = "Присоединяемся...";
    const result = await joinTeamByCode(pendingAuth.uid, code, pendingAuth.displayName || "Без имени");
    btn.disabled = false;
    btn.textContent = "Присоединиться";
    if (result.error) {
      $("#joinTeamError").textContent = result.error;
      $("#joinTeamError").hidden = false;
      return;
    }
    $("#joinTeamError").hidden = true;
    await activateTeam(result.teamId, result.login);
  });

  $("#teamGateBackBtn").addEventListener("click", () => {
    if (teamGateMode === "addTeam") {
      // Just came from "Вступить ещё в одну команду" mid-session — go back
      // to the app, not log out of it.
      pendingAuth = null;
      $("#teamGateScreen").hidden = true;
      showApp();
      switchTab("profile");
      return;
    }
    logout(); // signs out of the just-created/just-signed-in session and shows the login screen again
    setAuthMode("login");
  });

  // Signing out only lives in Профиль now — the home header's icon is the
  // notifications bell instead (see #notifBtn below).
  $("#logoutBtn2").addEventListener("click", logout);

  $("#notifBtn").addEventListener("click", () => {
    switchTab("feed");
    markNotificationsSeen();
  });

  $("#copyInviteBtn").addEventListener("click", async () => {
    const code = activeTeamMeta.inviteCode;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      showToast("📋", "Код скопирован!");
    } catch (e) {
      showToast("⚠️", "Не удалось скопировать — выделите код вручную");
    }
  });

  // "Вступить ещё в одну команду" reuses the same create/join screen as
  // login, just mid-session: seeds pendingAuth from the live Firebase Auth
  // session (rather than clearing currentUser) so createTeamForm/joinTeamForm
  // work completely unchanged, and marks the mode as "addTeam" so the
  // "Назад" button returns to the app instead of logging out.
  $("#joinAnotherTeamBtn").addEventListener("click", () => {
    if (!useCloud || !firebase.auth().currentUser || !currentUser) return;
    pendingAuth = { uid: firebase.auth().currentUser.uid, email: firebase.auth().currentUser.email, displayName: currentUser.name };
    teamGateMode = "addTeam";
    showTeamGate();
  });

  $("#switchTeamBtn").addEventListener("click", async () => {
    const list = $("#teamSwitchList");
    if (!list.hidden) { list.hidden = true; return; }
    if (!useCloud || !firebase.auth().currentUser) return;
    list.hidden = false;
    list.innerHTML = `<div class="team-switch-loading">Загружаем...</div>`;
    const uid = firebase.auth().currentUser.uid;
    const snap = await db.ref(`users/${uid}/memberships`).once("value");
    const memberships = snap.val() || {};
    const teamIds = Object.keys(memberships);
    if (teamIds.length <= 1) {
      list.innerHTML = `<div class="team-switch-empty">Вы состоите только в этой команде</div>`;
      return;
    }
    const rows = await Promise.all(teamIds.map(async (teamId) => {
      const metaSnap = await db.ref(`teams/${teamId}/meta/name`).once("value");
      const name = metaSnap.val() || "Команда";
      const isActive = teamId === activeTeamId;
      return `<button type="button" class="team-switch-item${isActive ? " active" : ""}" data-team-id="${teamId}" ${isActive ? "disabled" : ""}>
        <span class="team-switch-item-name">${name}</span>
        <span class="team-switch-item-status">${isActive ? "сейчас здесь" : "перейти →"}</span>
      </button>`;
    }));
    list.innerHTML = rows.join("");
  });

  $("#teamSwitchList").addEventListener("click", async (e) => {
    const btn = e.target.closest(".team-switch-item");
    if (!btn || btn.disabled) return;
    const teamId = btn.dataset.teamId;
    $("#teamSwitchList").hidden = true;
    await switchToTeam(teamId);
    showToast("🔀", "Команда переключена!");
  });

  $("#leaveTeamBtn").addEventListener("click", async () => {
    if (!currentUser) return;
    const teamName = activeTeamMeta.name || "этой команды";
    if (!window.confirm(`Выйти из «${teamName}»? Ваша активность останется в истории команды, но вы перестанете быть участником.`)) return;
    await leaveTeam(activeTeamId);
    showToast("👋", "Вы вышли из команды");
  });

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("#openStepsModal").addEventListener("click", () => {
    editingEntryId = null;
    $("#stepsModalTitle").textContent = "Добавить шаги";
    $("#saveStepsBtn").textContent = "Сохранить";
    $("#stepsInput").value = "";
    $("#stepsDate").max = getTodayStr();
    $("#stepsDate").value = getTodayStr();
    $("#stepsNote").value = "";
    openModal("stepsModal");
  });
  $("#openWorkoutModal").addEventListener("click", () => {
    editingEntryId = null;
    $("#workoutModalTitle").textContent = "Добавить тренировку";
    $("#saveWorkoutBtn").textContent = "Сохранить";
    $("#workoutMinutes").value = "";
    $("#workoutCalories").value = "";
    $("#workoutDate").max = getTodayStr();
    $("#workoutDate").value = getTodayStr();
    $("#workoutNote").value = "";
    openModal("workoutModal");
  });

  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => { closeModal(btn.dataset.close); editingEntryId = null; editingRecipeId = null; });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#photoLightbox").hidden) closePhotoLightbox();
  });

  $("#saveStepsBtn").addEventListener("click", () => {
    const val = parseInt($("#stepsInput").value, 10);
    if (!val || val <= 0) return;
    const date = $("#stepsDate").value || getTodayStr();
    const note = $("#stepsNote").value.trim();
    closeModal("stepsModal");
    if (editingEntryId) {
      updateStepsEntry(editingEntryId, val, date, note);
      editingEntryId = null;
    } else {
      addStepsEntry(val, date, note);
    }
  });

  $("#saveWorkoutBtn").addEventListener("click", () => {
    const type = $("#workoutType").value;
    const minutes = parseInt($("#workoutMinutes").value, 10);
    if (!minutes || minutes <= 0) return;
    const caloriesRaw = parseInt($("#workoutCalories").value, 10);
    const calories = caloriesRaw > 0 ? caloriesRaw : null;
    const date = $("#workoutDate").value || getTodayStr();
    const note = $("#workoutNote").value.trim();
    closeModal("workoutModal");
    if (editingEntryId) {
      updateWorkoutEntry(editingEntryId, type, minutes, calories, date, note);
      editingEntryId = null;
    } else {
      addWorkoutEntry(type, minutes, calories, date, note);
    }
  });

  document.querySelectorAll(".modal-backdrop").forEach((mb) => {
    mb.addEventListener("click", (e) => { if (e.target === mb) { mb.hidden = true; editingEntryId = null; editingRecipeId = null; } });
  });

  $("#historyList").addEventListener("click", (e) => {
    const editBtn = e.target.closest(".hi-edit");
    const delBtn = e.target.closest(".hi-delete");
    if (editBtn) {
      const entry = activities[currentUser.login] && activities[currentUser.login][editBtn.dataset.id];
      if (entry) openEditModalForEntry(entry);
      return;
    }
    if (delBtn) deleteEntry(delBtn.dataset.id);
  });

  $("#tripHistoryList").addEventListener("click", (e) => {
    const hideBtn = e.target.closest(".trip-history-entry-hide");
    if (hideBtn) hidePersonalGoal(hideBtn.dataset.id);
  });

  $("#feedLoadMoreBtn").addEventListener("click", () => {
    feedVisibleCount += FEED_PAGE_SIZE;
    renderFeed();
  });

  $("#feedList").addEventListener("click", (e) => {
    const reactBtn = e.target.closest(".reaction-btn");
    if (reactBtn) { toggleReaction(reactBtn.dataset.item, reactBtn.dataset.emoji); return; }

    const commentDel = e.target.closest(".feed-comment-del");
    if (commentDel) { deleteComment(commentDel.dataset.item, commentDel.dataset.cid); return; }

    const postDel = e.target.closest(".feed-post-del");
    if (postDel) { deletePost(postDel.dataset.item); return; }

    const photo = e.target.closest(".feed-post-photo.loaded");
    if (photo) { openPhotoLightbox(photo.src); return; }

    const btn = e.target.closest(".feed-comment-btn");
    if (btn) addCommentFromItem(btn.closest(".feed-item"));
  });
  $("#feedList").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.classList.contains("feed-comment-input")) {
      e.preventDefault();
      addCommentFromItem(e.target.closest(".feed-item"));
    }
  });

  // ---- Post compose (Лента) ----
  $("#postComposePhotoInput").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = ""; // lets picking the exact same file again still fire "change"
    if (!file) return;
    if (!file.type.startsWith("image/")) { showToast("⚠️", "Можно прикрепить только изображение"); return; }
    try {
      selectedPostPhoto = await compressImageFile(file, 1000, 0.72);
      $("#postComposePreviewImg").src = selectedPostPhoto;
      $("#postComposePreview").hidden = false;
    } catch (err) {
      showToast("⚠️", "Не удалось обработать фото");
    }
  });
  $("#postComposePhotoRemove").addEventListener("click", () => {
    selectedPostPhoto = null;
    $("#postComposePreviewImg").src = "";
    $("#postComposePreview").hidden = true;
  });
  $("#postComposeSubmitBtn").addEventListener("click", async () => {
    const input = $("#postComposeInput");
    const text = input.value.trim();
    if (!text && !selectedPostPhoto) return;
    const ok = await addPost(text, selectedPostPhoto);
    if (ok) {
      input.value = "";
      selectedPostPhoto = null;
      $("#postComposePreviewImg").src = "";
      $("#postComposePreview").hidden = true;
    }
  });

  wireSegmented("#themeSegmented", "themeChoice", (val) => { applyTheme(val); rerenderCurrentTab(); }); // re-render so the home chart's point-ring color (see renderWeekChart) updates immediately, not just on the next tab switch
  wireSegmented("#metricSegmented", "metric", (val) => { chartMetric = val; renderWeekChart(); });
  wireSegmented("#periodSegmented", "period", (val) => { chartPeriod = val; renderWeekChart(); });
  wireSegmented("#teamMetricSegmented", "metric", (val) => { teamChartMetric = val; renderTeam(); });
  wireSegmented("#teamPeriodSegmented", "period", (val) => { teamChartPeriod = val; renderTeam(); });

  $("#pointsInfoToggle").addEventListener("click", () => {
    const body = $("#pointsInfoBody");
    const chevron = $("#pointsInfoChevron");
    const willOpen = body.hidden;
    body.hidden = !willOpen;
    chevron.classList.toggle("open", willOpen);
  });

  $("#activityInfoToggle").addEventListener("click", () => {
    const body = $("#activityInfoBody");
    body.hidden = !body.hidden;
  });

  $("#yearReviewOpen").addEventListener("click", openYearReview);
  $("#yearReviewBack").addEventListener("click", closeYearReview);
  $("#yearReviewPrev").addEventListener("click", () => moveYearReviewSlide(-1));
  $("#yearReviewNext").addEventListener("click", () => moveYearReviewSlide(1));
  $("#yearReviewCards").addEventListener("scroll", updateYearReviewPosition, { passive: true });
  $("#yearReviewCards").addEventListener("click", replayYearReviewSlide);
  $("#yearReviewCards").addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    moveYearReviewSlide(event.key === "ArrowLeft" ? -1 : 1);
  });
  $("#yearReviewRetry").addEventListener("click", loadYearReview);
  $("#tripHistoryToggle").addEventListener("click", () => {
    const body = $("#tripHistoryBody");
    const chevron = $("#tripHistoryChevron");
    const willOpen = body.hidden;
    body.hidden = !willOpen;
    chevron.classList.toggle("open", willOpen);
  });

  $("#teamCardToggle").addEventListener("click", () => {
    const body = $("#teamCardBody");
    const chevron = $("#teamCardChevron");
    const willOpen = body.hidden;
    body.hidden = !willOpen;
    chevron.classList.toggle("open", willOpen);
  });

  $("#trophyCardBtn").addEventListener("click", openAchievementsScreen);
  $("#achievementsBackBtn").addEventListener("click", closeAchievementsScreen);

  // ---- Recipes ----
  $("#addRecipeBtn").addEventListener("click", () => openRecipeForm());

  $("#recipeSearchInput").addEventListener("input", (e) => {
    recipeSearchQuery = e.target.value;
    renderRecipes();
  });

  wireSegmented("#recipeCategorySegmented", "category", (val) => {
    recipeCategoryFilter = val;
    renderRecipes();
  });

  $("#recipeMineChip").addEventListener("click", () => {
    recipeMineOnly = !recipeMineOnly;
    $("#recipeMineChip").classList.toggle("active", recipeMineOnly);
    renderRecipes();
  });

  wireSegmented("#recipeCategoryFormSegmented", "category", (val) => { recipeFormCategory = val; });

  $("#addIngredientBtn").addEventListener("click", () => addIngredientRow());

  $("#recipeNoMacrosCheckbox").addEventListener("change", (e) => applyRecipeMacrosState(e.target.checked));

  $("#saveRecipeBtn").addEventListener("click", saveRecipeFromForm);

  $("#recipeList").addEventListener("click", (e) => {
    const card = e.target.closest(".recipe-card");
    if (!card) return;
    openRecipeDetail(card.dataset.id);
  });

  $("#editRecipeBtn").addEventListener("click", () => {
    const r = recipes[viewingRecipeId];
    if (!r) return;
    closeModal("recipeDetailModal");
    openRecipeForm({ ...r, id: viewingRecipeId });
  });

  $("#deleteRecipeBtn").addEventListener("click", () => {
    if (!viewingRecipeId) return;
    if (!window.confirm("Удалить этот рецепт без возможности восстановления?")) return;
    deleteRecipe(viewingRecipeId);
    closeModal("recipeDetailModal");
    showToast("🗑️", "Рецепт удалён");
  });

  function updateAvatarPreview() {
    const avatar = ($("#avatarGrid .avatar-choice.selected") || {}).dataset?.avatar || currentUser.avatar;
    const gradient = ($("#gradientGrid .gradient-choice.selected") || {}).dataset?.gradient || currentUser.avatarGradient;
    $("#avatarPreviewImg").src = avatarSrc(avatar);
    $("#avatarPreview").style.background = gradCss(gradient);
  }

  $("#editProfileBtn").addEventListener("click", () => {
    $("#profileNameInput").value = currentUser.name;
    document.querySelectorAll("#avatarGrid .avatar-choice").forEach((btn) => {
      btn.classList.toggle("selected", btn.dataset.avatar === currentUser.avatar);
    });
    document.querySelectorAll("#gradientGrid .gradient-choice").forEach((btn) => {
      btn.classList.toggle("selected", btn.dataset.gradient === (currentUser.avatarGradient || DEFAULT_AVATAR_GRADIENT));
    });
    updateAvatarPreview();
    openModal("profileModal");
  });

  $("#avatarGrid").addEventListener("click", (e) => {
    const btn = e.target.closest(".avatar-choice");
    if (!btn) return;
    document.querySelectorAll("#avatarGrid .avatar-choice").forEach((b) => b.classList.remove("selected"));
    btn.classList.add("selected");
    updateAvatarPreview();
  });

  $("#gradientGrid").addEventListener("click", (e) => {
    const btn = e.target.closest(".gradient-choice");
    if (!btn) return;
    document.querySelectorAll("#gradientGrid .gradient-choice").forEach((b) => b.classList.remove("selected"));
    btn.classList.add("selected");
    updateAvatarPreview();
  });

  $("#saveProfileBtn").addEventListener("click", () => {
    const name = $("#profileNameInput").value.trim();
    if (!name) return;
    const selectedAvatarBtn = $("#avatarGrid .avatar-choice.selected");
    const avatar = selectedAvatarBtn ? selectedAvatarBtn.dataset.avatar : currentUser.avatar;
    const selectedGradientBtn = $("#gradientGrid .gradient-choice.selected");
    const avatarGradient = selectedGradientBtn ? selectedGradientBtn.dataset.gradient : (currentUser.avatarGradient || DEFAULT_AVATAR_GRADIENT);
    closeModal("profileModal");
    saveProfile(currentUser.login, { name, avatar, avatarGradient });
    showToast("✏️", "Профиль обновлён!");
    rerenderCurrentTab();
  });

  $("#editGoalBtn").addEventListener("click", () => {
    $("#stepsGoalInput").value = currentUser.dailyGoal || DAILY_STEP_GOAL;
    openModal("editGoalModal");
  });

  $("#saveGoalBtn").addEventListener("click", () => {
    let goal = parseInt($("#stepsGoalInput").value, 10);
    if (!goal || goal < 1000) goal = DAILY_STEP_GOAL;
    if (goal > 30000) goal = 30000;
    closeModal("editGoalModal");
    saveProfile(currentUser.login, { dailyGoal: goal });
    showToast("👣", "Цель обновлена!");
    rerenderCurrentTab();
  });

  $("#extendGoalBtn").addEventListener("click", () => $("#editTripBtn").click());
  $("#editTripBtn").addEventListener("click", () => {
    tripModalMode = "edit";
    $("#editTripModalTitle").textContent = activeTeamMeta.status === "completed" ? "Продлить цель" : "Изменить поездку ✈️";
    $("#tripNameInput").value = activeTeamMeta.name || "";
    $("#tripDestinationInput").value = activeTeamMeta.destination || "";
    $("#tripDateInput").value = activeTeamMeta.tripDate || formatDate(activeTripDate);
    $("#editTripError").hidden = true;
    openModal("editTripModal");
  });

  $("#startNewGoalBtn").addEventListener("click", () => {
    tripModalMode = "new";
    $("#editTripModalTitle").textContent = "Новая цель ✈️";
    $("#tripNameInput").value = "";
    $("#tripDestinationInput").value = "";
    $("#tripDateInput").value = "";
    $("#editTripError").hidden = true;
    openModal("editTripModal");
  });

  $("#saveTripBtn").addEventListener("click", async () => {
    if (!isTeamOwner()) { closeModal("editTripModal"); return; } // defense in depth — button is already hidden for non-owners
    const name = $("#tripNameInput").value.trim();
    const destination = $("#tripDestinationInput").value.trim();
    const tripDate = $("#tripDateInput").value;
    const today = getTodayStr();
    if (!name || !destination || !tripDate || tripDate < today) {
      $("#editTripError").textContent = tripDate && tripDate < today ? "Выберите сегодня или более позднюю дату" : "Заполните все поля";
      $("#editTripError").hidden = false;
      return;
    }
    const patch = { name, destination, tripDate };
    const finish = activeTeamMeta.tripDate;
    if (finish && finish < today) {
      patch.streakBreaks = { ...activeTeamMeta.streakBreaks, [finish]: today };
    }
    if (tripModalMode === "new" || activeTeamMeta.status === "completed") {
      Object.assign(patch, { status: "active", closedAt: null });
    }
    if (tripModalMode === "new") patch.createdAt = Date.now();
    $("#saveTripBtn").disabled = true;
    try {
      if (!await saveTripMeta(patch)) {
        $("#editTripError").textContent = "Цель уже изменилась. Откройте её заново.";
        $("#editTripError").hidden = false;
        return;
      }
    } catch {
      $("#editTripError").textContent = "Не удалось сохранить цель. Повторите попытку.";
      $("#editTripError").hidden = false;
      return;
    } finally {
      $("#saveTripBtn").disabled = false;
    }
    closeModal("editTripModal");
    showToast("✈️", tripModalMode === "new" ? "Новая цель запущена!" : "Данные поездки обновлены!");
    rerenderCurrentTab();
  });
}

function wireSegmented(containerSel, dataAttr, onChange) {
  const container = $(containerSel);
  if (!container) return;
  container.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      container.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      onChange(btn.dataset[dataAttr]);
    });
  });
}

async function init() {
  initTheme(); // sync currentTheme/segmented control with what the inline <head> script already applied
  await loadUsersData(); // seeds USERS for local demo mode / before a team loads
  initFirebaseApp();
  wireEvents();

  const btn = $("#loginSubmitBtn");
  btn.disabled = true;
  try { localStorage.removeItem("tc_session"); } catch { /* Storage may be blocked. */ }
  $("#loginScreen").hidden = false;
  $("#appScreen").hidden = true;
  $("#loginHint").textContent = "Введите email и пароль для входа.";
  try {
    const restoredUser = await prepareAuthSession();
    if (!useCloud) throw new Error("Firebase Auth unavailable");
    if (restoredUser) await enterTeam(restoredUser.uid, restoredUser.email, "");
    firebase.auth().onAuthStateChanged(user => {
      if (!user && (currentUser || pendingAuth || profileSetupAuth)) logout();
    });
  } catch (error) {
    $("#loginError").textContent = "Не удалось подключить сервис входа. Проверьте соединение и обновите страницу.";
    $("#loginError").hidden = false;
  } finally {
    btn.disabled = !authSessionReady;
  }

}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) checkSessionExpiry();
});
window.addEventListener("pageshow", checkSessionExpiry);

document.addEventListener("DOMContentLoaded", async () => {
  try {
    await init();
  } catch (error) {
    console.warn("Ошибка запуска приложения:", error);
    $("#loginScreen").hidden = false;
    $("#loginSubmitBtn").disabled = true;
    $("#loginError").textContent = "Не удалось загрузить приложение. Проверьте соединение и обновите страницу.";
    $("#loginError").hidden = false;
  } finally {
    window.dispatchEvent(new Event("app-ready"));
  }
});
