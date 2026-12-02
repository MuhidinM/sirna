/**
 * The V-Taper plan (#240): the week, each gym day's exercises, the
 * checklists, the foods and the goals. Fixed for now; an editor can come
 * later, which is why it is data and not markup. Taken from the phone page
 * the plan started in.
 */

export type DayType = "gym" | "swim" | "rest";
export type StretchSet = "upper" | "legs";

export interface PlanDay {
  /** ISO weekday, Monday = 1. */
  weekday: number;
  short: string;
  full: string;
  label: string;
  type: DayType;
  sub?: string;
  stretch?: StretchSet;
  /** A line shown at the top of the day. */
  banner?: string;
}

export interface Exercise {
  id: string;
  name: string;
  sets: number;
  reps: string;
  /** The rep count that, hit on every set, means move up a weight. */
  top?: number;
  /** Seconds per set, not reps (the plank). */
  timed?: boolean;
  /** No weight to log (push-ups). */
  bodyweight?: boolean;
  /** Seconds to rest between sets. */
  rest: number;
  /** A key movement for the V-taper. */
  star?: boolean;
  target: string;
  setup: string;
  move: string;
  mistake: string;
}

export interface CheckItem {
  id: string;
  text: string;
  detail?: string;
  /** A heading inside the list, not a tickable item. */
  group?: boolean;
  indent?: boolean;
}

/**
 * What a serving holds, beyond protein (#246). Units: kcal for energy, grams
 * for carbs, fat and fiber, milligrams for iron and calcium. A food without a
 * value counts as unknown, not as zero.
 */
export const NUTRIENTS = [
  { key: "kcal", label: "Energy", unit: "kcal" },
  { key: "carbs", label: "Carbs", unit: "g" },
  { key: "fat", label: "Fat", unit: "g" },
  { key: "fiber", label: "Fiber", unit: "g" },
  { key: "iron", label: "Iron", unit: "mg" },
  { key: "calcium", label: "Calcium", unit: "mg" },
] as const;

export type NutrientKey = (typeof NUTRIENTS)[number]["key"];

export interface Food extends Partial<Record<NutrientKey, number>> {
  id: string;
  name: string;
  unit: string;
  /** Protein in grams per serving. */
  protein: number;
  note?: string;
  /** The cheapest protein: shown first and marked. */
  gold?: boolean;
  /** The values came from the AI (#246): an estimate you can correct. */
  ai?: boolean;
}

/**
 * A day's targets for a man gaining weight while training: energy above
 * upkeep, the rest from common daily values. Change them in Body, Plan.
 */
export const NUTRIENT_TARGETS: Readonly<Record<NutrientKey, number>> = {
  kcal: 2800,
  carbs: 350,
  fat: 80,
  fiber: 30,
  iron: 8,
  calcium: 1000,
};

export const WEEK: readonly PlanDay[] = [
  { weekday: 1, short: "Mon", full: "Monday", label: "Rest", type: "rest" },
  { weekday: 2, short: "Tue", full: "Tuesday", label: "Swim", type: "swim" },
  {
    weekday: 3,
    short: "Wed",
    full: "Wednesday",
    label: "Legs & Abs",
    type: "gym",
    stretch: "legs",
  },
  {
    weekday: 4,
    short: "Thu",
    full: "Thursday",
    label: "Push",
    type: "gym",
    stretch: "upper",
    sub: "Chest, shoulders, triceps",
  },
  {
    weekday: 5,
    short: "Fri",
    full: "Friday",
    label: "Pull",
    type: "gym",
    stretch: "upper",
    sub: "Back width & biceps",
    banner: "Hands are just hooks: pull with your elbows.",
  },
  { weekday: 6, short: "Sat", full: "Saturday", label: "Rest", type: "rest" },
  {
    weekday: 7,
    short: "Sun",
    full: "Sunday",
    label: "Shoulders & Upper",
    type: "gym",
    stretch: "upper",
    sub: "Shoulder width & upper body bonus",
    banner:
      "Weigh-in morning: step on the scale before you eat, fasted, after the bathroom. Log it under Weight.",
  },
];

export const WORKOUTS: Readonly<Record<number, readonly Exercise[]>> = {
  3: [
    {
      id: "gsq",
      name: "Goblet Squat",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 120,
      target: "Quads & glutes",
      setup:
        "Hold 1 dumbbell vertically against your chest. Feet slightly wider than shoulders, toes slightly out.",
      move: "Sit straight down between your legs until thighs are parallel. Chest up, heels flat on the floor.",
      mistake: "Knees caving inward: keep them tracking out over your toes.",
    },
    {
      id: "lunge",
      name: "Dumbbell Lunges",
      sets: 3,
      reps: "10/leg",
      rest: 90,
      target: "Legs & balance",
      setup: "Dumbbells at your sides, feet hip-width apart.",
      move: "Step forward and slowly drop your back knee to just short of the floor, then push back up.",
      mistake: "Walking a tightrope: keep feet hip-width like standing on train tracks.",
    },
    {
      id: "rdl",
      name: "Dumbbell Romanian Deadlift",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 120,
      target: "Hamstrings & lower back",
      setup: "Hold dumbbells in front of your thighs and lock a tiny soft bend in your knees.",
      move: "Push hips straight back like closing a car door with your butt, sliding dumbbells down your shins until you feel a deep hamstring stretch.",
      mistake: "Squatting down or rounding the lower back: keep your back flat.",
    },
    {
      id: "plank",
      name: "Plank",
      sets: 3,
      reps: "30–60 s",
      timed: true,
      rest: 60,
      target: "Full core",
      setup: "Forearms under shoulders, body in one straight line.",
      move: "Squeeze abs and glutes tight and hold.",
      mistake: "Hips sagging, or butt lifted up like a triangle.",
    },
    {
      id: "legr",
      name: "Lying Leg Raises",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 60,
      target: "Lower abs",
      setup: "Lie flat with hands slightly under your hips.",
      move: "Lift straight legs up, then lower very slowly without letting heels touch down.",
      mistake: "Lower back arching off the floor: bend knees into knee raises if it does.",
    },
  ],
  4: [
    {
      id: "idp",
      name: "Incline Dumbbell Press",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 120,
      target: "Upper chest",
      setup: "Bench at a 30–45° angle.",
      move: "Push dumbbells up without banging them together; lower slowly over 2–3 s to just below chest level.",
      mistake: "Elbows flared out like a T: angle them slightly down like an arrow.",
    },
    {
      id: "sdsp",
      name: "Seated Dumbbell Shoulder Press",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 120,
      target: "Overall shoulders",
      setup: "Bench one notch below vertical, back flat on the pad.",
      move: "Start at ear level with elbows slightly forward, press straight up.",
      mistake: "Arching your lower back off the pad.",
    },
    {
      id: "lat1",
      name: "Dumbbell Lateral Raises",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 90,
      star: true,
      target: "Side shoulders (#1 shoulder widener)",
      setup: "Very light weight (2–5 kg). Tiny locked bend in your elbows.",
      move: "Push dumbbells out toward the side walls, up to shoulder height only.",
      mistake: "Shrugging or swinging: keep shoulders pressed down away from your ears.",
    },
    {
      id: "pu1",
      name: "Push-ups",
      sets: 3,
      reps: "8–12",
      top: 12,
      bodyweight: true,
      rest: 90,
      target: "Chest & core",
      setup: "Hands slightly wider than shoulders, body straight like a board.",
      move: "Lower with elbows angled back like an arrow, then push up. Beginner hack: hands on a bench or knees on the floor.",
      mistake: "Letting form break down: elevate your hands before you let hips sag.",
    },
    {
      id: "tpd",
      name: "Cable Tricep Pushdowns",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 90,
      target: "Triceps (back of arms)",
      setup: "High cable with bar or rope. Glue upper arms tightly to your ribs.",
      move: "Push straight down, squeeze 1 s, raise slowly back to chest height.",
      mistake: "Elbows drifting forward: only your forearms move.",
    },
  ],
  5: [
    {
      id: "lpd",
      name: "Lat Pulldown",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 120,
      star: true,
      target: "Lats (#1 back-widening machine)",
      setup: "Lock knees under the pads, grip slightly wider than shoulders.",
      move: "Lean back very slightly, chest up, pull the bar to your upper chest by driving elbows down to your ribs.",
      mistake: "Pulling behind your neck or leaning way back.",
    },
    {
      id: "row1",
      name: "One-Arm Dumbbell Row",
      sets: 3,
      reps: "10–12/arm",
      top: 12,
      rest: 90,
      target: "Back width & thickness",
      setup: "One hand and knee on a flat bench, back flat like a tabletop.",
      move: "Pull the dumbbell back toward your hip, then stretch all the way down slowly.",
      mistake: "Pulling toward your armpit.",
    },
    {
      id: "scr",
      name: "Seated Cable Row",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 120,
      target: "Middle back & posture",
      setup: "Sit tall with a slight knee bend.",
      move: "Pull the handle to your belly button, squeezing shoulder blades together like pinching a pen.",
      mistake: "Rocking your torso back and forth.",
    },
    {
      id: "curl1",
      name: "Dumbbell Bicep Curls",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 90,
      target: "Biceps",
      setup: "Palms forward, elbows tucked at your sides.",
      move: "Curl up, then lower slowly over 2–3 s.",
      mistake: "Swinging your hips or back.",
    },
    {
      id: "ham",
      name: "Dumbbell Hammer Curls",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 90,
      target: "Outer arms & forearms",
      setup: "Palms facing each other, thumbs up like holding hammers.",
      move: "Curl up and lower slowly.",
      mistake: "Any swinging at all.",
    },
  ],
  7: [
    {
      id: "lat2",
      name: "Dumbbell Lateral Raises",
      sets: 4,
      reps: "10–12",
      top: 12,
      rest: 90,
      star: true,
      target: "Side shoulders (extra 4th set)",
      setup: "Light weight, tiny bend in your elbows.",
      move: "Push out toward the walls and pause at the top.",
      mistake: "Shrugging: keep shoulders pressed down.",
    },
    {
      id: "lpdw",
      name: "Lat Pulldown (Wide Grip)",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 120,
      target: "Back width",
      setup: "Wide grip, knees locked under the pads.",
      move: "Pull elbows down to your ribs, bar to upper chest, full stretch at the top.",
      mistake: "Pulling behind your neck or leaning way back.",
    },
    {
      id: "fdb",
      name: "Flat Dumbbell Bench Press",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 120,
      target: "Middle chest",
      setup: "Lie on a flat bench, dumbbells at chest level.",
      move: "Press up, then lower slowly over 2–3 s.",
      mistake: "Elbows flared like a T: same arrow angle as the incline press.",
    },
    {
      id: "rdf",
      name: "Rear Delt Flyes",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 90,
      target: "Back of shoulders (3D round look)",
      setup:
        "Sit on the edge of a bench and lean your chest toward your knees. Very light dumbbells (2–3 kg).",
      move: "Raise arms out like opening wings and squeeze the back of your shoulders.",
      mistake: "Swinging, or going too heavy.",
    },
    {
      id: "fin",
      name: "Bicep Curls or Push-ups",
      sets: 3,
      reps: "10–12",
      top: 12,
      rest: 90,
      target: "Arms or chest finisher",
      setup: "Pick whichever feels fresher today.",
      move: "Strict, slow control on every rep.",
      mistake: "Rushing reps to finish the session.",
    },
  ],
};

export const PRE_GYM: readonly CheckItem[] = [
  { id: "water", text: "Big glass of water" },
  {
    id: "carb",
    text: "Quick carb snack",
    detail: "1 banana, 2–3 dates, or 1 slice of bread with jam or honey",
  },
];

export const WARM_UP: readonly CheckItem[] = [
  { id: "walk", text: "10-min brisk walk to the gym", detail: "Your built-in cardio warm-up" },
  { id: "group", text: "5-min dynamic mobility", group: true },
  { id: "circ", text: "Arm circles", detail: "30 s forward + 30 s backward", indent: true },
  { id: "roll", text: "Shoulder rolls", detail: "30 s", indent: true },
  { id: "open", text: "Chest openers / arm hugs", detail: "30 s", indent: true },
  { id: "twist", text: "Torso twists", detail: "30 s", indent: true },
  { id: "swing", text: "Leg swings", detail: "30 s each leg", indent: true },
  { id: "bwsq", text: "10 slow bodyweight squats", indent: true },
  {
    id: "light",
    text: "1 light warm-up set on exercise 1",
    detail: "About 50% of your working weight",
  },
];

export const COOL_DOWN: Readonly<Record<StretchSet, readonly CheckItem[]>> = {
  upper: [
    { id: "chest", text: "Doorway / wall chest stretch", detail: "30 s per side" },
    { id: "cross", text: "Cross-body shoulder stretch", detail: "30 s per side" },
    { id: "tri", text: "Overhead tricep stretch", detail: "30 s per side" },
    { id: "latst", text: "Standing side-bend lat stretch", detail: "30 s per side" },
    { id: "breath", text: "Deep slow breathing", detail: "5–6 slow breaths" },
    { id: "home", text: "10-min relaxed walk home" },
  ],
  legs: [
    { id: "quad", text: "Standing quad stretch", detail: "30 s per leg" },
    { id: "hams", text: "Hamstring toe-reach stretch", detail: "30 s per leg" },
    { id: "fig4", text: "Seated figure-4 glute stretch", detail: "30 s per leg" },
    { id: "cobra", text: "Gentle cobra ab stretch", detail: "30 s" },
    { id: "breath", text: "Deep slow breathing", detail: "5–6 slow breaths" },
    { id: "home", text: "10-min relaxed walk home" },
  ],
};

export const SWIM_PREP: readonly CheckItem[] = [
  {
    id: "bfast",
    text: "Hearty carb breakfast 1 hour before",
    detail: "Bread, dinich wot, banana, milk",
  },
  { id: "bottle", text: "Pack your water bottle" },
];

export const FOODS: readonly Food[] = [
  // Values per serving are typical estimates; correct them in Body, Plan.
  {
    id: "egg",
    name: "Whole egg",
    unit: "1 egg",
    protein: 6,
    kcal: 72,
    carbs: 0,
    fat: 5,
    fiber: 0,
    iron: 0.9,
    calcium: 28,
  },
  {
    id: "milk",
    name: "Milk",
    unit: "1 glass (250 ml)",
    protein: 8,
    kcal: 150,
    carbs: 12,
    fat: 8,
    fiber: 0,
    iron: 0.1,
    calcium: 300,
  },
  {
    id: "bread",
    name: "Bread",
    unit: "2 slices",
    protein: 6,
    kcal: 160,
    carbs: 30,
    fat: 2,
    fiber: 2,
    iron: 1.8,
    calcium: 70,
  },
  {
    id: "pb",
    name: "Peanut butter",
    unit: "2 tbsp",
    protein: 8,
    kcal: 190,
    carbs: 7,
    fat: 16,
    fiber: 2,
    iron: 0.6,
    calcium: 15,
    note: "+200 easy calories",
  },
  {
    id: "misir",
    name: "Misir wot (red lentils)",
    unit: "1 big serving",
    protein: 16,
    kcal: 300,
    carbs: 40,
    fat: 9,
    fiber: 14,
    iron: 5,
    calcium: 40,
  },
  {
    id: "dinich",
    name: "Dinich wot (potatoes)",
    unit: "1 big serving",
    protein: 4,
    kcal: 250,
    carbs: 40,
    fat: 9,
    fiber: 4,
    iron: 1.2,
    calcium: 25,
    note: "Cheap carbs for energy",
  },
  {
    id: "soy",
    name: "Soy chunks",
    unit: "50 g dry, cooked",
    protein: 25,
    kcal: 172,
    carbs: 16,
    fat: 0.5,
    fiber: 6.5,
    iron: 10,
    calcium: 175,
    gold: true,
  },
  {
    id: "meat",
    name: "Beef / lamb meal",
    unit: "1 palm-sized serving",
    protein: 28,
    kcal: 250,
    carbs: 0,
    fat: 15,
    fiber: 0,
    iron: 2.6,
    calcium: 15,
    note: "4–6× a week",
  },
  {
    id: "tuna",
    name: "Canned tuna",
    unit: "1 can",
    protein: 24,
    kcal: 190,
    carbs: 0,
    fat: 10,
    fiber: 0,
    iron: 1.4,
    calcium: 15,
    note: "1–3× a week",
  },
];

/** The recommended starter day: 105 g before a meat or tuna meal. */
export const STARTER_DAY: Readonly<Record<string, number>> = {
  egg: 3,
  milk: 2,
  bread: 3,
  pb: 1,
  misir: 1,
  dinich: 1,
  soy: 1,
};

/** What the swim-day refuel adds on top of a normal day. */
export const SWIM_REFUEL: Readonly<Record<string, number>> = {
  bread: 1,
  pb: 1,
  milk: 1,
  dinich: 1,
};

/** Grams of protein a day: the target zone. */
export const PROTEIN_LOW = 100;
export const PROTEIN_HIGH = 120;

/** Body weight in grams: where the plan starts, the goal and the stretch goal. */
export const WEIGHT_START_G = 60_000;
export const WEIGHT_GOAL_G = 66_000;
export const WEIGHT_STRETCH_G = 68_000;
/** Progress photos every this many weeks. */
export const PHOTO_EVERY_WEEKS = 4;
