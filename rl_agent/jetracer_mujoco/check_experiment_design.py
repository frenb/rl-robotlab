"""Validate a JetRacer (MuJoCo) experiment design for the dashboard: JSON in/out."""
import json
import sys

import experiment_design

if __name__ == "__main__":
    try:
        fields = experiment_design.validate(json.load(sys.stdin))
    except experiment_design.ExperimentDesignError as exc:
        json.dump({"ok": False, "error": str(exc)}, sys.stdout)
    else:
        json.dump({"ok": True, "fields": fields}, sys.stdout)
