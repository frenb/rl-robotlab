import math
import unittest

import reward_parity as rp


class CompareTest(unittest.TestCase):
    def test_identical_streams_pass(self):
        xs = [0.1 * i for i in range(100)]
        r = rp.compare(xs, list(xs))
        self.assertTrue(r["passed"])
        self.assertTrue(r["identical"])

    def test_scaled_copy_fails_on_total(self):
        xs = [1.0 + 0.1 * math.sin(i) for i in range(100)]
        r = rp.compare(xs, [2 * x for x in xs])
        self.assertFalse(r["passed"])
        self.assertAlmostEqual(r["correlation"], 1.0)
        self.assertTrue(any("total reward" in p for p in r["problems"]))

    def test_small_noise_passes(self):
        xs = [math.sin(i / 5) for i in range(100)]
        ys = [x + 0.01 * ((i % 3) - 1) for i, x in enumerate(xs)]
        self.assertTrue(rp.compare(xs, ys)["passed"])

    def test_uncorrelated_fails(self):
        xs = [math.sin(i / 5) for i in range(100)]
        ys = [math.cos(i * 1.7) for i in range(100)]
        r = rp.compare(xs, ys)
        self.assertFalse(r["passed"])
        self.assertTrue(any("correlation" in p for p in r["problems"]))

    def test_all_zero_candidate_fails(self):
        r = rp.compare([1.0] * 100, [0.0] * 100)
        self.assertFalse(r["passed"])
        self.assertTrue(any("zero on every step" in p for p in r["problems"]))

    def test_constant_streams_compare_by_difference(self):
        self.assertTrue(rp.compare([-0.01] * 100, [-0.01] * 100)["passed"])
        self.assertFalse(rp.compare([-0.01] * 100, [-0.02] * 100)["passed"])

    def test_non_finite_fails(self):
        r = rp.compare([1.0, 2.0], [1.0, float("nan")])
        self.assertFalse(r["passed"])

    def test_terms_are_notes_not_failures(self):
        xs = [0.5] * 10
        r = rp.compare(xs, list(xs), ref_terms={"alive": xs, "goal": [0.0] * 10},
                       cand_terms={"alive": xs, "goal": [0.0] * 10, "speed": [0.0] * 10})
        self.assertTrue(r["passed"])
        self.assertIn("term goal never fired in this rollout", r["notes"])
        self.assertIn("term speed is new in the candidate", r["notes"])

    def test_reweighted_minor_term_fails_even_when_totals_agree(self):
        big = [-200.0 if i % 20 == 0 else 0.0 for i in range(100)]
        small = [0.01 * (1 + math.sin(i)) for i in range(100)]
        ref = [b + s for b, s in zip(big, small)]
        cand = [b + 2 * s for b, s in zip(big, small)]
        r = rp.compare(ref, cand, ref_terms={"fall": big, "track": small},
                       cand_terms={"fall": big, "track": [2 * s for s in small]})
        self.assertFalse(r["passed"])
        self.assertEqual(r["problems"], [r["problems"][0]])
        self.assertIn("term track", r["problems"][0])

    def test_dropped_or_added_term_that_fires_fails(self):
        xs = [0.5] * 10
        r = rp.compare(xs, xs, ref_terms={"alive": xs}, cand_terms={"bonus": xs})
        self.assertFalse(r["passed"])
        self.assertEqual(len(r["problems"]), 2)

    def test_length_mismatch_raises(self):
        with self.assertRaises(ValueError):
            rp.compare([1.0], [1.0, 2.0])


if __name__ == "__main__":
    unittest.main()
