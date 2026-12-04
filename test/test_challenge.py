"""The student challenge kit: validator, VPLanet converter, and the shipped example."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PY = sys.executable
EXAMPLE = ROOT / "challenge" / "example" / "baseline_offline_run.json"
SWEEP = ROOT / "challenge" / "example" / "dynamo_sweep.json"
VPLANET_JSON = ROOT / "challenge" / "example" / "vplanet_offline_run.json"
VPLANET_CASE = ROOT / "challenge" / "example" / "vplanet_case"
TEMPLATE = ROOT / "challenge" / "vplanet" / "template"


def run_py(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run([PY, *args], cwd=ROOT, capture_output=True, text=True)


class ChallengeKitTests(unittest.TestCase):
    def test_shipped_explorer_example_validates(self):
        result = run_py("challenge/validate_offline_run.py", str(EXAMPLE))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Valid.", result.stdout)
        data = json.loads(EXAMPLE.read_text(encoding="utf-8"))
        self.assertEqual(data["schema"], "mars-explorer-offline-run/v1")
        self.assertFalse(data["example"])
        self.assertEqual(len(data["runs"]), 10)
        self.assertTrue(all(run["dynamo_on"] is False for run in data["runs"]))

    def test_shipped_dynamo_sweep_validates_and_names_the_pathways(self):
        result = run_py("challenge/validate_offline_run.py", str(SWEEP))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("1152 run(s)", result.stdout)
        data = json.loads(SWEEP.read_text(encoding="utf-8"))
        self.assertEqual(data["schema"], "mars-explorer-offline-run/v2")
        self.assertFalse(data["example"])
        self.assertIn("fast-stir", data["findings"]["pathway_counts"])
        self.assertIn("fast-thermal", data["findings"]["pathway_counts"])
        self.assertGreater(data["findings"]["pathway_counts"]["background"], 0)
        self.assertFalse(data["findings"]["any_protective"])
        self.assertLess(data["findings"]["max_moment_Am2"], 2.5e24)

        def pick(**wanted):
            hits = [run for run in data["runs"] if all(run[key] == value for key, value in wanted.items())]
            self.assertEqual(len(hits), 1, wanted)
            return hits[0]

        # 300 km, 10 km/s, 45°, 1650 km core, default knobs: basin is valid,
        # the geodynamo is the background one, and the Gunell gate fails.
        baseline = pick(
            impactor_diameter_m=300_000,
            water_fraction=0,
            velocity_m_s=10_000,
            angle_deg=45,
            radio_scale=1,
            core_preset_code=0,
            spin_threshold=0.02,
            core_heat_fraction=0.01,
        )
        self.assertTrue(baseline["dynamo_on"])
        self.assertEqual(baseline["pathway"], "background")
        self.assertFalse(baseline["protective"])
        self.assertFalse(baseline["stratified"])
        self.assertTrue(baseline["load_valid"])
        self.assertEqual(baseline["regime"], "slip")
        self.assertEqual(baseline["time_to_onset_yr"], 0)

        # Same body, faster: the core stratifies and the background dynamo
        # comes back only after the hot lid diffuses.
        delayed = pick(
            impactor_diameter_m=300_000,
            water_fraction=0,
            velocity_m_s=15_000,
            angle_deg=45,
            radio_scale=1,
            core_preset_code=0,
            spin_threshold=0.02,
            core_heat_fraction=0.01,
        )
        self.assertTrue(delayed["stratified"])
        self.assertEqual(delayed["pathway"], "background")
        self.assertGreater(delayed["time_to_onset_yr"], 1e7)
        self.assertTrue(delayed["load_valid"])

        # Dead heat budget, low stirring threshold, fast impact: stirring.
        stirred = pick(
            impactor_diameter_m=300_000,
            water_fraction=0,
            velocity_m_s=25_000,
            angle_deg=20,
            radio_scale=1.5,
            core_preset_code=0,
            spin_threshold=0.001,
            core_heat_fraction=0.01,
        )
        self.assertEqual(stirred["pathway"], "fast-stir")
        self.assertTrue(stirred["dynamo_on"])
        self.assertFalse(stirred["protective"])
        self.assertEqual(stirred["time_to_onset_yr"], 0)

        # Dead heat budget and a large core-heat fraction: the thermal pulse.
        heated = pick(
            impactor_diameter_m=400_000,
            water_fraction=0,
            velocity_m_s=15_000,
            angle_deg=45,
            radio_scale=1.5,
            core_preset_code=0,
            spin_threshold=0.02,
            core_heat_fraction=0.35,
        )
        self.assertEqual(heated["pathway"], "fast-thermal")
        self.assertTrue(heated["load_valid"])
        self.assertGreater(heated["time_to_onset_yr"], 1e7)

        dead = pick(
            impactor_diameter_m=300_000,
            water_fraction=0,
            velocity_m_s=10_000,
            angle_deg=45,
            radio_scale=1.5,
            core_preset_code=0,
            spin_threshold=0.02,
            core_heat_fraction=0.01,
        )
        self.assertFalse(dead["dynamo_on"])
        self.assertEqual(dead["pathway"], "none")
        self.assertIsNone(dead["time_to_onset_yr"])

    def test_shipped_vplanet_example_validates_and_reconverts(self):
        result = run_py("challenge/validate_offline_run.py", str(VPLANET_JSON))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out.json"
            converted = run_py(
                "challenge/vplanet_to_explorer.py",
                str(VPLANET_CASE),
                "-o",
                str(out),
            )
            self.assertEqual(converted.returncode, 0, converted.stdout + converted.stderr)
            self.assertEqual(json.loads(out.read_text(encoding="utf-8")), json.loads(VPLANET_JSON.read_text(encoding="utf-8")))
        run = json.loads(VPLANET_JSON.read_text(encoding="utf-8"))["runs"][0]
        self.assertFalse(run["dynamo_on"])
        self.assertTrue(run["vplanet_moment_was_positive"])
        self.assertAlmostEqual(run["magnetic_moment_Am2"], 0.831838 * 80e21, delta=1e18)
        self.assertEqual(run["vplanet_moment_positive_until_Gyr"], 0.5)

    def test_template_inputs_match_the_finished_example(self):
        for name in ("mars.in", "case.json"):
            self.assertEqual((TEMPLATE / name).read_text(encoding="utf-8"), (VPLANET_CASE / name).read_text(encoding="utf-8"))

    def test_validator_rejects_a_fake_example_flag_and_a_hole(self):
        fake = json.loads((ROOT / "data" / "offline_runs" / "EXAMPLE.json").read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "fake.json"
            path.write_text(json.dumps(fake), encoding="utf-8")
            rejected = run_py("challenge/validate_offline_run.py", str(path))
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("example must be false", rejected.stdout)

            fake["example"] = False
            fake["runs"] = [
                run
                for run in fake["runs"]
                if not (run["impactor_diameter_m"] == 10000 and run["water_fraction"] == 0.5)
            ]
            path.write_text(json.dumps(fake), encoding="utf-8")
            hole = run_py("challenge/validate_offline_run.py", str(path))
            self.assertNotEqual(hole.returncode, 0)
            self.assertIn("hole", hole.stdout)


if __name__ == "__main__":
    unittest.main()
