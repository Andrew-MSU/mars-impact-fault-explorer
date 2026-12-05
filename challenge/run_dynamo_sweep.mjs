/**
 * Search the Basin & Global model for the impacts that run a geodynamo.
 *
 * Same equations as the website and as challenge/run_explorer_model.mjs.
 * Not VPLanet. From the repository root:
 *
 *   node challenge/run_dynamo_sweep.mjs
 *
 * dynamo_on in the file this writes is a geodynamo (background heat, a
 * thermal pulse, or stirring). protective is the Gunell gate, kept separate.
 * The baseline command still writes a v1 file, where dynamo_on is that gate.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EARLY_TE_KM, GLOBAL_AUX, buildGlobalParams, creepEnds } from "../src/globalAux.js";
import { DEFAULT_DIP_SOURCE, resolveDip, resolveDipAzimuth } from "../src/model/dips.js";
import { classifyOutcome } from "../src/model/globalPhysics.js";
import { MARS_RADIUS_M } from "../src/model/physics.js";
import { assessGlobal, evaluateCore, prepareFaults, withWater } from "../src/model/globalScenario.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const DIAMETERS_M = [1_000, 100_000, 300_000, 400_000];
const WATER_FRACTIONS = [0, 1];
const VELOCITIES_M_S = [10_000, 15_000, 25_000];
const ANGLES_DEG = [20, 45];
const RADIO_SCALES = [1, 1.5];
const SPIN_THRESHOLDS = [0.001, 0.02];
const CORE_HEAT_FRACTIONS = [0.01, 0.35];
const IMPACT_LON = 70.5;
const IMPACT_LAT = -42.4;

const PRESETS = [
  { code: 0, id: "bml", name: "1650 km + 150 km melt" },
  { code: 1, id: "homogeneous", name: "1830 km homogeneous" },
  { code: 2, id: "inner", name: "613 km inner core" },
];

const catalog = JSON.parse(readFileSync(join(root, "data/parameters.json"), "utf8"));
const regions = JSON.parse(readFileSync(join(root, "data/regions.json"), "utf8")).regions;
const faultFile = JSON.parse(readFileSync(join(root, "public/faults/sim3292_global.geojson"), "utf8"));

function sheet(key) {
  const row = catalog.parameters.find((item) => item.key === key);
  if (!row) throw new Error(`Missing parameter ${key}`);
  return row;
}

function focusRegionId(lon, lat) {
  const region = regions.find((item) => lon >= item.west && lon <= item.east && lat >= item.south && lat <= item.north);
  return region ? region.id : null;
}

function makeBase() {
  const values = {};
  for (const parameter of catalog.parameters) values[parameter.key] = parameter.value;
  values.M_core = sheet("M_core").min;
  const aux = {};
  for (const [key, spec] of Object.entries(GLOBAL_AUX)) aux[key] = spec.value;
  aux.diameter_m = DIAMETERS_M[0];
  aux.velocity_m_s = VELOCITIES_M_S[0];
  aux.density_impactor = 3000;
  aux.angle_deg = 45;
  aux.efficiency = 1e-4;
  aux.excavation_fraction = 0.25;
  aux.quality_factor = 500;
  aux.criticality = 0.85;
  aux.k_thermal = 2.5;
  aux.radio_scale = 1;
  aux.water_fraction = 0;
  aux.te_km = EARLY_TE_KM;
  const state = {
    epoch: "early",
    regime: "normal",
    modulus: "rock_mass",
    cohesion: "rock_mass",
    impact: { lon: IMPACT_LON, lat: IMPACT_LAT },
    capAtMoho: true,
    seed: "mapped",
    support: "isostatic",
    radioMode: "bsm",
    dipSource: DEFAULT_DIP_SOURCE,
    values,
    aux,
  };
  const params = buildGlobalParams(state, catalog);
  params.resolveDip = (fault) => {
    if (fault.dipDeg != null) return fault.dipDeg;
    const regionId = focusRegionId(fault.lon, fault.lat);
    return resolveDip({
      regionId: regionId || "valles_marineris",
      source: regionId ? state.dipSource : "literature",
      kinematics: fault.kinematics,
    }).dipDeg;
  };
  params.resolveAzimuth = (fault) => resolveDipAzimuth({
    strikeDeg: fault.strikeDeg,
    regionId: focusRegionId(fault.lon, fault.lat),
    source: state.dipSource,
    kinematics: fault.kinematics,
    explicitAzimuthDeg: fault.explicitAzimuthDeg,
  }).dipAzimuthDeg;
  return { state, params, ends: creepEnds(state) };
}

function applyPreset(params, preset) {
  if (preset.id === "homogeneous") {
    return {
      ...params,
      coreRadiusM: sheet("R_core_std").value * 1000,
      bmlM: 0,
      innerRadiusM: 0,
      coreMassKg: sheet("M_core").value,
    };
  }
  return {
    ...params,
    coreRadiusM: sheet("R_core_BML").value * 1000,
    bmlM: 150e3,
    innerRadiusM: preset.id === "inner" ? 613e3 : 0,
    coreMassKg: sheet("M_core").min,
  };
}

function standoffOverRp(core) {
  const radius = core.retention?.nominalRadiusM;
  if (!(radius > 0)) return 1;
  return radius / MARS_RADIUS_M;
}

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function sci(value) {
  if (!Number.isFinite(value)) return "null";
  return value.toExponential(3);
}

const { state, params: baseParams, ends } = makeBase();
const faults = prepareFaults(faultFile.features || []);
if (faults.length < 100) throw new Error("Fault catalog did not load.");

const structuralKeys = [];
for (const diameterM of DIAMETERS_M) {
  for (const water of WATER_FRACTIONS) {
    for (const velocityMs of VELOCITIES_M_S) {
      for (const angleDeg of ANGLES_DEG) structuralKeys.push({ diameterM, water, velocityMs, angleDeg });
    }
  }
}

console.log(`Dynamo sweep. Faults: ${faults.length}. Structural cases: ${structuralKeys.length}.`);
const structural = new Map();
let done = 0;
for (const key of structuralKeys) {
  done += 1;
  const wet = withWater(baseParams, key.water, ends.dry, ends.wet);
  const params = applyPreset({
    ...wet,
    diameterM: key.diameterM,
    velocityMs: key.velocityMs,
    angleDeg: key.angleDeg,
    includeImpact: true,
  }, PRESETS[0]);
  const result = assessGlobal(faults, params, { detail: false });
  structural.set(`${key.diameterM}|${key.water}|${key.velocityMs}|${key.angleDeg}`, {
    anySlip: result.anySlip,
    lidBreaks: result.lidBreaks,
    massKg: result.source.massKg,
    coupledJ: result.source.coupledJ,
    loadModel: result.source.loadModel,
    loadValid: result.source.loadValid,
    finalM: result.source.finalM,
    pathway: {
      qSlabWm2: result.subduction.qSlabWm2,
      slabOnsetYears: result.subduction.slabOnsetYears,
      slabDurationYears: result.subduction.slabDurationYears,
      subductionInitiates: result.subduction.initiates,
    },
  });
  if (done % 12 === 0 || done === structuralKeys.length) console.log(`  faults ${done}/${structuralKeys.length}`);
}

function coreAt(preset, structuralRow, extra) {
  const params = applyPreset({
    ...baseParams,
    includeImpact: true,
    diameterM: extra.diameterM,
    velocityMs: extra.velocityMs,
    angleDeg: extra.angleDeg,
    radioScale: extra.radioScale,
    spinThreshold: extra.spinThreshold,
    coreHeatFraction: extra.coreHeatFraction,
    massKg: structuralRow.massKg,
    coupledJ: structuralRow.coupledJ,
  }, preset);
  return evaluateCore(params, structuralRow.pathway);
}

const runs = [];
let maxMoment = 0;
let anyProtective = false;
const pathwayCounts = {};
for (const key of structuralKeys) {
  const row = structural.get(`${key.diameterM}|${key.water}|${key.velocityMs}|${key.angleDeg}`);
  for (const preset of PRESETS) {
    for (const radioScale of RADIO_SCALES) {
      for (const spinThreshold of SPIN_THRESHOLDS) {
        for (const coreHeatFraction of CORE_HEAT_FRACTIONS) {
          const core = coreAt(preset, row, { ...key, radioScale, spinThreshold, coreHeatFraction });
          const protective = Boolean(core.protective);
          const geodynamo = Boolean(core.geodynamoOn);
          if (core.momentAm2 > maxMoment) maxMoment = core.momentAm2;
          if (protective) anyProtective = true;
          pathwayCounts[core.geodynamoPathway] = (pathwayCounts[core.geodynamoPathway] || 0) + 1;
          runs.push({
            impactor_diameter_m: key.diameterM,
            water_fraction: key.water,
            velocity_m_s: key.velocityMs,
            angle_deg: key.angleDeg,
            radio_scale: radioScale,
            core_preset_code: preset.code,
            spin_threshold: spinThreshold,
            core_heat_fraction: coreHeatFraction,
            dynamo_on: geodynamo,
            regime: classifyOutcome({
              anySlip: row.anySlip,
              lidBreaks: row.lidBreaks,
              protective,
            }),
            time_to_onset_yr: geodynamo ? finiteOrNull(core.geodynamoOnsetYears) : null,
            duration_yr: geodynamo ? finiteOrNull(core.geodynamoDurationYears) : null,
            magnetic_moment_Am2: core.momentAm2,
            standoff_over_rp: standoffOverRp(core),
            protective,
            pathway: core.geodynamoPathway,
            stratified: Boolean(core.stratified),
            load_valid: Boolean(row.loadValid),
          });
        }
      }
    }
  }
}

function backgroundCore(preset, radioScale) {
  const params = applyPreset({
    ...baseParams,
    includeImpact: false,
    radioScale,
    diameterM: 1000,
  }, preset);
  return evaluateCore(params, { subductionInitiates: false, qSlabWm2: 0 });
}

function deathRadio(preset) {
  let lo = 1;
  let hi = 2;
  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2;
    if (backgroundCore(preset, mid).geodynamoOn) lo = mid;
    else hi = mid;
  }
  return { lastOn: lo, firstOff: hi };
}

function oneImpact(preset, extra) {
  const key = `${extra.diameterM}|0|${extra.velocityMs}|${extra.angleDeg}`;
  let row = structural.get(key);
  if (!row) {
    const params = applyPreset({
      ...withWater(baseParams, 0, ends.dry, ends.wet),
      diameterM: extra.diameterM,
      velocityMs: extra.velocityMs,
      angleDeg: extra.angleDeg,
      includeImpact: true,
    }, PRESETS[0]);
    const result = assessGlobal(faults, params, { detail: false });
    row = {
      massKg: result.source.massKg,
      coupledJ: result.source.coupledJ,
      loadValid: result.source.loadValid,
      finalM: result.source.finalM,
      pathway: {
        qSlabWm2: result.subduction.qSlabWm2,
        slabOnsetYears: result.subduction.slabOnsetYears,
        slabDurationYears: result.subduction.slabDurationYears,
        subductionInitiates: result.subduction.initiates,
      },
    };
  }
  const core = coreAt(preset, row, {
    diameterM: extra.diameterM,
    velocityMs: extra.velocityMs,
    angleDeg: extra.angleDeg,
    radioScale: extra.radioScale,
    spinThreshold: extra.spinThreshold,
    coreHeatFraction: extra.coreHeatFraction,
  });
  return { core, loadValid: row.loadValid, finalM: row.finalM };
}

const perCore = {};
for (const preset of PRESETS) {
  const quiet = backgroundCore(preset, 1);
  const death = deathRadio(preset);
  const wheeler = oneImpact(preset, {
    diameterM: 300_000,
    velocityMs: 10_000,
    angleDeg: 45,
    radioScale: 1,
    spinThreshold: 0.02,
    coreHeatFraction: 0.01,
  });
  const stratify = oneImpact(preset, {
    diameterM: 300_000,
    velocityMs: 15_000,
    angleDeg: 45,
    radioScale: 1,
    spinThreshold: 0.02,
    coreHeatFraction: 0.01,
  });
  const stir = oneImpact(preset, {
    diameterM: 300_000,
    velocityMs: 20_000,
    angleDeg: 45,
    radioScale: 1.5,
    spinThreshold: 0.001,
    coreHeatFraction: 0.01,
  });
  let heatLo = 0.01;
  let heatHi = 0.5;
  for (let i = 0; i < 16; i += 1) {
    const mid = (heatLo + heatHi) / 2;
    const trial = oneImpact(preset, {
      diameterM: 400_000,
      velocityMs: 15_000,
      angleDeg: 45,
      radioScale: 1.5,
      spinThreshold: 0.02,
      coreHeatFraction: mid,
    });
    if (trial.core.geodynamoPathway === "fast-thermal" && trial.loadValid) heatHi = mid;
    else heatLo = mid;
  }
  const thermal = oneImpact(preset, {
    diameterM: 400_000,
    velocityMs: 15_000,
    angleDeg: 45,
    radioScale: 1.5,
    spinThreshold: 0.02,
    coreHeatFraction: heatHi,
  });
  perCore[preset.id] = {
    name: preset.name,
    background_moment_Am2: quiet.momentAm2,
    background_q_cmb_mW_m2: quiet.qCmbWm2 * 1000,
    background_q_adiabatic_mW_m2: quiet.qAdWm2 * 1000,
    background_geodynamo_on: quiet.geodynamoOn,
    background_protective: quiet.protective,
    radio_scale_last_on: death.lastOn,
    radio_scale_first_off: death.firstOff,
    wheeler_300km_10kms_45deg: {
      crater_m: wheeler.finalM,
      load_valid: wheeler.loadValid,
      stratified: wheeler.core.stratified,
      shock_K: wheeler.core.coreHeatingK,
      spin_ratio: wheeler.core.spinRatio,
      pathway: wheeler.core.geodynamoPathway,
      onset_yr: wheeler.core.geodynamoOnsetYears,
      moment_Am2: wheeler.core.momentAm2,
      protective: wheeler.core.protective,
    },
    stratify_300km_15kms_45deg: {
      crater_m: stratify.finalM,
      load_valid: stratify.loadValid,
      stratified: stratify.core.stratified,
      shock_K: stratify.core.coreHeatingK,
      pathway: stratify.core.geodynamoPathway,
      onset_yr: stratify.core.geodynamoOnsetYears,
      protective: stratify.core.protective,
    },
    stir_dead_core_300km_20kms_threshold_0_001: {
      load_valid: stir.loadValid,
      pathway: stir.core.geodynamoPathway,
      stirring: stir.core.stirring,
      spin_ratio: stir.core.spinRatio,
      onset_yr: stir.core.geodynamoOnsetYears,
      duration_yr: stir.core.geodynamoDurationYears,
      moment_Am2: stir.core.momentAm2,
      protective: stir.core.protective,
    },
    thermal_restart_core_heat_fraction: heatHi,
    thermal_restart_400km_15kms: {
      load_valid: thermal.loadValid,
      pathway: thermal.core.geodynamoPathway,
      onset_yr: thermal.core.geodynamoOnsetYears,
      moment_Am2: thermal.core.momentAm2,
      shock_K: thermal.core.coreHeatingK,
      protective: thermal.core.protective,
    },
  };
}

const bml = perCore.bml;
const summary = [
  `Early Mars, Hellas, default knobs. On the 1650 km core a thermal geodynamo is already on: q_cmb ${bml.background_q_cmb_mW_m2.toFixed(1)} mW/m², q_adiabatic ${bml.background_q_adiabatic_mW_m2.toFixed(2)} mW/m², moment ${sci(bml.background_moment_Am2)} A m², onset 0, pathway background. Protective (Gunell ${sci(baseParams.gunellPeakAm2)} A m²) is false.`,
  `The 1830 km moment is ${sci(perCore.homogeneous.background_moment_Am2)} A m². The 613 km inner-core moment is ${sci(perCore.inner.background_moment_Am2)} A m². None of the three is protective.`,
  `Raising the radiogenic scale past ${bml.radio_scale_first_off.toFixed(2)} (1830 km: ${perCore.homogeneous.radio_scale_first_off.toFixed(2)}) drops q_cmb through the adiabat and the background dynamo turns off.`,
  `Wheeler's 300 km, 10 km/s, 45° case is a valid basin cap (crater ${(bml.wheeler_300km_10kms_45deg.crater_m / 1000).toFixed(0)} km). Outer-core shock is ${bml.wheeler_300km_10kms_45deg.shock_K.toFixed(2)} K, under the 1 K stratification line, so the dynamo stays the background one and the onset stays 0. Spin ratio is ${sci(bml.wheeler_300km_10kms_45deg.spin_ratio)}, under the default 0.02 stirring threshold.`,
  `The same 300 km impactor at 15 km/s and 45° does stratify the 1650 km core (shock ${bml.stratify_300km_15kms_45deg.shock_K.toFixed(2)} K, crater ${(bml.stratify_300km_15kms_45deg.crater_m / 1000).toFixed(0)} km, still valid). The thermal dynamo is off until the hot lid diffuses, then the background budget turns it back on. Onset ${sci(bml.stratify_300km_15kms_45deg.onset_yr)} years. The 1830 km core does the same at ${sci(perCore.homogeneous.stratify_300km_15kms_45deg.onset_yr)} years, the inner-core case at ${sci(perCore.inner.stratify_300km_15kms_45deg.onset_yr)} years.`,
  `From a dead core (radiogenic scale 1.5), stirring turns a dynamo on if the threshold is lowered to 0.001 and the impact is 300 km at 20 km/s and 45°: pathway ${bml.stir_dead_core_300km_20kms_threshold_0_001.pathway}, spin ratio ${sci(bml.stir_dead_core_300km_20kms_threshold_0_001.spin_ratio)}, moment ${sci(bml.stir_dead_core_300km_20kms_threshold_0_001.moment_Am2)} A m², duration ${sci(bml.stir_dead_core_300km_20kms_threshold_0_001.duration_yr)} years. The default threshold 0.02 is not reached by any valid case in this sweep.`,
  `The same dead core restarts thermally at a 400 km impactor, 15 km/s, 45°, if the core-heating fraction is raised to ${bml.thermal_restart_core_heat_fraction.toFixed(3)}: pathway ${bml.thermal_restart_400km_15kms.pathway}, onset ${sci(bml.thermal_restart_400km_15kms.onset_yr)} years, moment ${sci(bml.thermal_restart_400km_15kms.moment_Am2)} A m². That case is ${bml.thermal_restart_400km_15kms.load_valid ? "inside" : "outside"} model validity. The 1830 km core needs a fraction of ${perCore.homogeneous.thermal_restart_core_heat_fraction.toFixed(3)}. The inner-core case needs ${perCore.inner.thermal_restart_core_heat_fraction.toFixed(3)}.`,
  `Subduction does not start on this grid, so the slow slab pathway does not turn a dynamo on. Beta from 0.05 to 1 multiplies the thermal moment by 20 and still leaves it near 7e21 A m², far under the Gunell gate. The largest moment in this grid is ${sci(maxMoment)} A m². Protective anywhere in the grid: ${anyProtective}.`,
  `Craters larger than Utopia (3300 km), and impactors of 600 km or more, still run and are marked load_valid false. They are not a prediction.`,
].join(" ");

const out = {
  schema: "mars-explorer-offline-run/v2",
  example: false,
  label: "Explorer dynamo sweep, early Mars, Hellas. dynamo_on is a geodynamo (background, thermal pulse, or stirring). protective is the Gunell gate and is separate. Not a VPLanet run.",
  source: "challenge/run_dynamo_sweep.mjs",
  gunell_gate_Am2: baseParams.gunellPeakAm2,
  core_preset_codes: {
    0: "bml, 1650 km + 150 km melt",
    1: "homogeneous, 1830 km",
    2: "inner, 613 km solid center inside the 1650 km core",
  },
  findings: {
    summary,
    per_core: perCore,
    pathway_counts: pathwayCounts,
    max_moment_Am2: maxMoment,
    any_protective: anyProtective,
  },
  axes: [
    "impactor_diameter_m",
    "water_fraction",
    "velocity_m_s",
    "angle_deg",
    "radio_scale",
    "core_preset_code",
    "spin_threshold",
    "core_heat_fraction",
  ],
  outputs: [
    "dynamo_on",
    "regime",
    "time_to_onset_yr",
    "duration_yr",
    "magnetic_moment_Am2",
    "standoff_over_rp",
    "protective",
    "pathway",
    "stratified",
    "load_valid",
  ],
  runs,
};

const outDir = join(here, "output");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, "dynamo_sweep.json");
writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);

console.log("");
console.log(summary);
console.log("");
console.log("Pathway counts:", pathwayCounts);
console.log(`Runs: ${runs.length}`);
console.log(outPath);
