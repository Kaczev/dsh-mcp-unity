---
name: unity-gameplay-and-assets
description: Use for Unity or Tuanjie gameplay rules, physics, runtime lifetimes, materials, prefabs, and imported or loaded assets.
---

# Change gameplay and assets

Load `unity` in this agent and verify the target with `unity-project-context`. Inspect the existing gameplay code, packages, scene wiring, and asset consumers before writing.

## Test the rule, not just the setup

Define the starting state, trigger, expected result, and reset. Keep authored settings separate from mutable runtime state. Choose event, frame, or physics timing for the work; give subscriptions, coroutines, and async tasks an owner that starts and cleans them up. Test disable, scene exit, or pooled reuse when relevant.

For physics, identify [2D](https://docs.unity3d.com/2022.3/Documentation/ScriptReference/MonoBehaviour.OnTriggerEnter2D.html) versus [3D](https://docs.unity3d.com/2022.3/Documentation/ScriptReference/Collider.OnTriggerEnter.html) first. Verify colliders, trigger flags, body configuration, layers, and simulation timing, then observe the collision or trigger and its gameplay effect. Check package versions before changing package-specific behavior.

## Limit asset changes to the intended consumers

- Distinguish an instance, prefab source, shared asset, and runtime copy. Preserve asset identity and `.meta` files; inspect dependencies before moving or deleting content. Check importer and render-pipeline settings before changing an asset to fix its appearance.
- Use `unity_material` with an explicit `Assets/.../*.mat` path. `create` may overwrite; `modify` changes every consumer of the shared asset. Both call `SaveAssets`, even in Play Mode. For a change to one renderer, use an unused asset path and assign its intended slot. Verify properties with `info`: unknown properties can be ignored despite a success reply. Check the slot in the Inspector; `get_gameobject` omits material bindings.
- For Addressables or another loading system, confirm the installed version and who owns load and release. An assigned reference does not prove the runtime load works.

Reproduce the behavior and check persistence with `unity-verification-and-recovery`. Profile before optimizing and repeat the same measurement afterward; a successful import or a good-looking frame is not a gameplay or performance test.
