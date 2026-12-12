#!/usr/bin/env python3
"""Merge the fork overlay into a chart copy's values.yaml (paswolf fork tooling).

Usage: paswolf-chart-values.py <chart values.yaml> <values-paswolf.yaml>

`just package-chart` runs this on its temporary copy of the chart, so the
packaged chart carries the fork's images and privacy defaults without
`-f values-paswolf.yaml`. The values.yaml in Git stays identical to upstream.

Maps merge key by key; any other value in the overlay replaces the chart's.
Comments in values.yaml are kept.
"""

import sys

try:
    from ruamel.yaml import YAML
except ImportError:
    sys.exit("paswolf-chart-values: needs ruamel.yaml (pip install ruamel.yaml)")


def merge(base, overlay, path=""):
    for key, value in overlay.items():
        here = f"{path}.{key}" if path else str(key)
        if key in base and isinstance(base[key], dict) and isinstance(value, dict):
            merge(base[key], value, here)
        elif key in base and isinstance(base[key], dict) != isinstance(value, dict):
            sys.exit(f"paswolf-chart-values: {here} is a map on one side only")
        else:
            base[key] = value


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__.strip().splitlines()[2])
    values_path, overlay_path = sys.argv[1], sys.argv[2]
    yaml = YAML()
    yaml.preserve_quotes = True
    yaml.width = 4096
    yaml.indent(mapping=2, sequence=4, offset=2)
    with open(values_path) as f:
        values = yaml.load(f)
    with open(overlay_path) as f:
        overlay = yaml.load(f)
    if not isinstance(overlay, dict) or not overlay:
        sys.exit(f"paswolf-chart-values: {overlay_path} holds no settings")
    merge(values, overlay)
    with open(values_path, "w") as f:
        yaml.dump(values, f)


if __name__ == "__main__":
    main()
