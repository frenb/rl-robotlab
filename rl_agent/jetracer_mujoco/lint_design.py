"""Lint a JetRacer (MuJoCo) reward design for the dashboard: JSON in on stdin, JSON out."""
import json
import sys

import reward_design

if __name__ == "__main__":
    request = json.load(sys.stdin)
    json.dump(reward_design.lint(request.get("code") or "", request.get("default_terms"),
                                 request.get("library")), sys.stdout)
