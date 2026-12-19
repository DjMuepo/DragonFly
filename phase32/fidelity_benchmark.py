"""Offline DragonFly Phase 3.2 benchmark. No network, provider or app imports."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import struct
import sys
from pathlib import Path

AXES = ("width", "depth", "height")
MAX_TRIANGLES = 200_000
SCHEMA = 1


def positive(value, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        raise ValueError(f"{name} must be a positive finite number")
    return float(value)


def count(value, name):
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"{name} must be a positive integer")
    return value


def dimensions(value, name, partial=False):
    if not isinstance(value, dict) or not set(value).issubset(AXES):
        raise ValueError(f"{name} requires width, depth and height keys in mm")
    if not partial and set(value) != set(AXES):
        raise ValueError(f"{name} requires all three dimensions")
    return {axis: positive(value[axis], f"{name}.{axis}") for axis in AXES if axis in value}


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def binary_stl(path):
    """DragonFly's binary manufacturing STL uses X width, Y depth, Z height.

    Weld only exactly equal coordinates, count vertex-connected groups and edges.
    A closed-edge check is not proof of manifoldness, wall thickness or printability.
    No normalization, repair, or automatic rescaling is performed.
    """
    with path.open("rb") as handle:
        header = handle.read(84)
        if len(header) != 84:
            raise ValueError("Not a complete binary STL")
        triangles = struct.unpack_from("<I", header, 80)[0]
        if not 1 <= triangles <= MAX_TRIANGLES:
            raise ValueError(f"Binary STL must contain 1–{MAX_TRIANGLES} triangles")
        if path.stat().st_size != 84 + 50 * triangles:
            raise ValueError("STL must be binary with a matching triangle count; export binary STL from DragonFly")
        vertex_ids = {}
        parents = []
        sizes = []
        edges = {}
        low = [math.inf] * 3
        high = [-math.inf] * 3

        def root(i):
            while parents[i] != i:
                parents[i] = parents[parents[i]]
                i = parents[i]
            return i

        def union(a, b):
            a, b = root(a), root(b)
            if a == b:
                return
            if sizes[a] < sizes[b]:
                a, b = b, a
            parents[b] = a
            sizes[a] += sizes[b]

        degenerate = 0
        for _ in range(triangles):
            values = struct.unpack("<12fH", handle.read(50))
            points = [tuple(values[i:i+3]) for i in (3, 6, 9)]
            if not all(math.isfinite(x) for point in points for x in point):
                raise ValueError("STL contains non-finite vertex coordinates")
            ids = []
            for point in points:
                if point not in vertex_ids:
                    vertex_ids[point] = len(parents)
                    parents.append(len(parents))
                    sizes.append(1)
                ids.append(vertex_ids[point])
                for i, coordinate in enumerate(point):
                    low[i] = min(low[i], coordinate)
                    high[i] = max(high[i], coordinate)
            a, b, c = points
            u = [b[i] - a[i] for i in range(3)]
            v = [c[i] - a[i] for i in range(3)]
            cross = (u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0])
            if len(set(ids)) != 3 or not any(cross):
                degenerate += 1
            union(ids[0], ids[1])
            union(ids[1], ids[2])
            for a, b in ((ids[0], ids[1]), (ids[1], ids[2]), (ids[2], ids[0])):
                edge = (min(a,b), max(a,b))
                edges[edge] = edges.get(edge, 0) + 1
        if handle.read(1):
            raise ValueError("Unexpected trailing STL bytes")
    extents = {axis: high[i] - low[i] for i, axis in enumerate(AXES)}
    dimensions(extents, "STL extents")
    return {
        "dimensions_native": extents,
        "faces": triangles,
        "connected_parts": len({root(i) for i in range(len(parents))}),
        "closed_edges": degenerate == 0 and all(n == 2 for n in edges.values()),
        "boundary_edges": sum(n == 1 for n in edges.values()),
        "nonmanifold_edges": sum(n > 2 for n in edges.values()),
        "degenerate_faces": degenerate,
        "sha256": sha256(path),
    }


def result_for(case, variant, folder, tolerances, stl_override=None):
    if not isinstance(variant, dict):
        raise ValueError("Each variant must be an object")
    vid = variant.get("id")
    if not isinstance(vid, str) or not vid.strip():
        raise ValueError("Each variant requires a nonempty id")
    reference = case.get("reference", {})
    target = dimensions(reference.get("dimensions_mm", {}), "reference.dimensions_mm", partial=True)
    expected_parts = reference.get("expected_parts")
    if expected_parts is not None:
        expected_parts = count(expected_parts, "reference.expected_parts")
    calibrated = variant.get("scale_status") == "calibrated"
    if variant.get("scale_status") not in ("calibrated", "unknown"):
        raise ValueError("scale_status must be calibrated or unknown")
    anchor = variant.get("calibrated_axis")
    if anchor is not None and anchor not in AXES:
        raise ValueError("calibrated_axis must be width, depth, height or null")
    # An unspecified calibration anchor cannot establish any independent physical accuracy.
    if not calibrated and anchor is not None:
        raise ValueError("Unknown scale cannot have a calibration axis")
    capture = {}
    if variant.get("source_photo"):
        capture["source_photo_sha256"] = sha256(folder / variant["source_photo"])
    stl = stl_override or variant.get("stl")
    if stl:
        if variant.get("stl_axes") != "dragonfly_z_up":
            raise ValueError(f"{vid}: explicitly confirm stl_axes=dragonfly_z_up before evaluating an STL")
        if calibrated and variant.get("stl_units") != "mm":
            raise ValueError(f"{vid}: calibrated STL requires explicitly confirmed stl_units=mm")
        geometry = binary_stl(folder / stl)
        dims_native = geometry["dimensions_native"]
        evidence = "local_binary_stl"
    else:
        observed = variant.get("observed")
        if not isinstance(observed, dict):
            raise ValueError(f"{vid}: provide a binary STL or an observed geometry report")
        dims_native = dimensions(observed.get("dimensions_native"), "observed.dimensions_native")
        water = observed.get("watertight")
        if not isinstance(water, bool):
            raise ValueError("observed.watertight must be true or false")
        geometry = {"dimensions_native": dims_native, "faces": count(observed.get("faces"), "observed.faces"),
                    "connected_parts": count(observed.get("connected_parts"), "observed.connected_parts"),
                    "reported_watertight": water}
        evidence = "reported_geometry_not_independently_recomputed"
    checks = {}
    for axis in AXES:
        if axis not in target:
            checks[axis] = {"status": "not_measured", "reason": "no independent physical measurement"}
        elif not calibrated or anchor is None:
            checks[axis] = {"status": "not_measured", "reason": "unknown scale or calibration anchor"}
        elif axis == anchor:
            checks[axis] = {"status": "calibration_anchor", "reference_mm": target[axis],
                            "model_mm": dims_native[axis], "reason": "used to set scale; not independent accuracy"}
        else:
            actual = dims_native[axis]
            signed = actual - target[axis]
            threshold = max(tolerances["absolute_mm"], target[axis] * tolerances["relative_percent"] / 100)
            checks[axis] = {"status": "pass" if abs(signed) <= threshold else "fail",
                            "reference_mm": target[axis], "model_mm": actual,
                            "signed_error_mm": round(signed, 6), "absolute_error_percent": round(abs(signed) / target[axis] * 100, 6),
                            "threshold_mm": threshold}
    count_status = "not_measured" if expected_parts is None else ("pass" if geometry["connected_parts"] == expected_parts else "fail")
    measured = [c for c in checks.values() if c["status"] in ("pass", "fail")]
    status = "fail" if any(c["status"] == "fail" for c in measured) else (
        "pass" if len(measured) == 2 else "partial" if measured else "not_measured")
    return {"id": vid, "evidence": evidence, "provider": variant.get("provider", "not_recorded"),
            "scale_status": variant["scale_status"], "calibration_axis": anchor, "geometry": geometry,
            "component_check": {"status": count_status, "expected": expected_parts, "actual": geometry["connected_parts"]},
            "dimension_checks": checks, "independent_dimensions_tested": len(measured),
            "dimensional_benchmark": status, "capture": capture, "shape_fidelity": "not_measured",
            "wall_thickness": "not_measured", "printability": "not_verified"}


def evaluate(manifest, folder, case_id=None, measurements=None, stls=None):
    if not isinstance(manifest, dict) or manifest.get("schema_version") != SCHEMA:
        raise ValueError("Expected benchmark manifest schema_version=1")
    cases = manifest.get("cases")
    if not isinstance(cases, list) or not cases:
        raise ValueError("At least one case is required")
    case_ids = [c.get("id") for c in cases]
    if any(not isinstance(c, str) or not c for c in case_ids) or len(set(case_ids)) != len(case_ids):
        raise ValueError("Cases require unique nonempty ids")
    if case_id and case_id not in case_ids:
        raise ValueError(f"Unknown case: {case_id}")
    if (measurements or stls) and case_id is None and len(cases) != 1:
        raise ValueError("Choose --case when overriding data in a multi-case manifest")
    selected = [c for c in cases if case_id is None or c["id"] == case_id]
    rates = manifest.get("tolerances", {})
    tolerances = {"absolute_mm": positive(rates.get("absolute_mm", 2), "absolute_mm"),
                  "relative_percent": positive(rates.get("relative_percent", 5), "relative_percent")}
    reports = []
    for original in selected:
        case = dict(original)
        reference = dict(case.get("reference", {}))
        reference["dimensions_mm"] = {**reference.get("dimensions_mm", {}), **(measurements or {})}
        case["reference"] = reference
        variants = case.get("variants", [])
        if not isinstance(variants, list) or not variants:
            raise ValueError("At least one variant per case is required")
        ids = [v.get("id") for v in variants]
        if any(not isinstance(v, str) or not v for v in ids) or len(set(ids)) != len(ids):
            raise ValueError("Variants require unique nonempty ids per case")
        if stls and not set(stls).issubset(ids):
            raise ValueError("STL override refers to an unknown variant")
        results = [result_for(case, v, folder, tolerances, (stls or {}).get(v["id"])) for v in variants]
        reports.append({"case_id": case["id"], "reference": reference, "variants": results})
    return {"schema_version": SCHEMA, "tolerances_provisional": tolerances,
            "paid_provider_calls": 0, "cases": reports,
            "limitations": ["Screenshot observations are not independently recomputed.",
                            "Bounding-box accuracy is not shape fidelity; comparison requires real measurements and matching orientation.",
                            "The scale calibration dimension is excluded from independent checks.",
                            "STL vertex/edge checks use exact coordinate welding; they cannot prove printability or detect all topology defects.",
                            "Tolerance is an internal trial threshold, not a manufacturing specification."]}


def display(report):
    for case in report["cases"]:
        print(f"\n{case['case_id']} — Phase 3.2")
        for v in case["variants"]:
            geometry = v["geometry"]
            dims = geometry["dimensions_native"]
            unit = "mm (reported calibrated)" if v["scale_status"] == "calibrated" else "model units"
            print(f"  {v['id']}: {geometry['connected_parts']} part(s), {geometry['faces']:,} faces; "
                  f"W {dims['width']:.3f} x D {dims['depth']:.3f} x H {dims['height']:.3f} {unit}")
            print(f"    Components: {v['component_check']['status']}; dimensional benchmark: {v['dimensional_benchmark']} "
                  f"({v['independent_dimensions_tested']}/2 independent axes); evidence: {v['evidence']}")
            for axis, item in v["dimension_checks"].items():
                details = (f" ({item['signed_error_mm']:+.3f} mm)" if "signed_error_mm" in item else "")
                print(f"    {axis}: {item['status']}{details}")
    print("\nShape fidelity, wall thickness and printability: not verified. Paid provider calls: 0.")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--case")
    for a in AXES:
        parser.add_argument(f"--{a}-mm", type=float)
    parser.add_argument("--stl", action="append", default=[], metavar="VARIANT=PATH",
                        help="Optional local binary STL path, with confirmed axis/unit metadata in manifest")
    parser.add_argument("--output", type=Path, help="Write a new JSON report (never overwrites an existing file)")
    args = parser.parse_args(argv)
    try:
        measurements = {a: getattr(args, f"{a}_mm") for a in AXES if getattr(args, f"{a}_mm") is not None}
        stls = {}
        for s in args.stl:
            key, sep, path = s.partition("=")
            if not sep or not key or not path or key in stls:
                raise ValueError("--stl requires unique VARIANT=PATH pairs")
            stls[key] = str(Path(path).resolve())
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
        report = evaluate(manifest, args.manifest.resolve().parent, args.case, measurements, stls)
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            with args.output.open("x", encoding="utf-8") as out:
                json.dump(report, out, indent=2, allow_nan=False)
                out.write("\n")
        display(report)
        if args.output:
            print(f"Report written: {args.output}")
    except (ValueError, OSError, TypeError, KeyError, AttributeError, struct.error) as error:
        print(f"Benchmark error: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
