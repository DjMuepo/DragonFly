"""Synthetic mesh fixtures for Phase 3 geometry tests."""
from __future__ import annotations

import numpy as np
import trimesh


def _merge(parts):
    return trimesh.util.concatenate(parts)


def bottle_with_debris() -> trimesh.Trimesh:
    body = trimesh.creation.cylinder(radius=0.35, height=1.6, sections=32)
    neck = trimesh.creation.cylinder(radius=0.12, height=0.5, sections=24)
    neck.apply_translation([0, 0, 1.05])
    debris = []
    for offset in ([1.2, 0.4, 0.2], [-1.0, -0.6, 0.9]):
        speck = trimesh.creation.icosphere(subdivisions=1, radius=0.02)
        speck.apply_translation(offset)
        debris.append(speck)
    return _merge([body, neck, *debris])


def multi_part_object() -> trimesh.Trimesh:
    a = trimesh.creation.box(extents=[1, 1, 1])
    b = trimesh.creation.cylinder(radius=0.45, height=1.0, sections=24)
    b.apply_translation([1.8, 0, 0])
    return _merge([a, b])


def with_thin_component() -> trimesh.Trimesh:
    body = trimesh.creation.box(extents=[1, 1, 1])
    plate = trimesh.creation.box(extents=[1.0, 1.0, 0.004])
    plate.apply_translation([0, 0, 1.2])
    return _merge([body, plate])


def rotated_lying_bottle() -> trimesh.Trimesh:
    mesh = trimesh.creation.cylinder(radius=0.3, height=1.6, sections=32)
    mesh.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, [1, 0, 0]))
    return mesh


def nonmanifold_mesh() -> trimesh.Trimesh:
    """Three triangles sharing a single edge."""
    vertices = np.array([[0, 0, 0], [1, 0, 0], [0.5, 1, 0], [0.5, -1, 0], [0.5, 0, 1]], dtype=float)
    return trimesh.Trimesh(vertices=vertices, faces=[[0, 1, 2], [0, 1, 3], [0, 1, 4]], process=False)


def textured_box() -> trimesh.Trimesh:
    from PIL import Image

    mesh = trimesh.creation.box(extents=[1, 1, 1])
    unwrapped = trimesh.Trimesh(vertices=mesh.vertices[mesh.faces].reshape(-1, 3), faces=np.arange(len(mesh.faces) * 3).reshape(-1, 3), process=False)
    uv = np.random.default_rng(1).random((len(unwrapped.vertices), 2))
    image = Image.new("RGB", (8, 8), (200, 40, 40))
    unwrapped.visual = trimesh.visual.TextureVisuals(uv=uv, material=trimesh.visual.material.PBRMaterial(baseColorTexture=image))
    return unwrapped


def textured_with_debris() -> trimesh.Trimesh:
    base = textured_box()
    speck = trimesh.creation.icosphere(subdivisions=1, radius=0.02)
    speck.apply_translation([2.0, 0, 0])
    faces = speck.faces + len(base.vertices)
    vertices = np.vstack([base.vertices, speck.vertices])
    uv = np.vstack([base.visual.uv, np.zeros((len(speck.vertices), 2))])
    mesh = trimesh.Trimesh(vertices=vertices, faces=np.vstack([base.faces, faces]), process=False)
    mesh.visual = trimesh.visual.TextureVisuals(uv=uv, material=base.visual.material)
    return mesh


def lying_necked_bottle() -> trimesh.Trimesh:
    """Body plus narrower neck lying on its side along X (Y is up)."""
    body = trimesh.creation.cylinder(radius=0.35, height=1.6, sections=32)
    neck = trimesh.creation.cylinder(radius=0.12, height=0.5, sections=24)
    neck.apply_translation([0, 0, 1.05])
    mesh = _merge([body, neck])
    mesh.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, [0, 1, 0]))
    return mesh
