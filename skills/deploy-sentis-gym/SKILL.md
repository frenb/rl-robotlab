---
name: deploy-sentis-gym
description: Clones a Unity gym scene, strips its ROS node, copies an mjlab 31x2 ONNX into StreamingAssets, and binds it with Sentis. Use when the user wants a gym scene to run an mjlab policy in the player without ros-server, or asks to deploy, export, or wire an ONNX policy into a Unity scene with Sentis.
---

# Deploy a Sentis gym scene

Turns a lockstep gym scene into an in-player scene: no `RosNode`, a
`SentisCarDriver` on the MuJoCo car, and the mjlab graph in
`unity6.6/Assets/StreamingAssets` (`policy.onnx` for the editor,
`policy.sentis` for a player). The tool is `deploy_sentis_scene` in
`mcp/console/src/tools/sentis.js` (registered from `mcp/console/src/index.js`).
The observation contract is `docs/jetracer-onnx-contract.md`. The home-track
scene `real2sim-home-track-mujoco` maps to task
`Mjlab-Real2SimFences-Flat-JetRacer` (`robots/jetracer_mujoco/robot.yaml`).

This does not build a player exe and does not change the source scene. Existing
lockstep gyms still need ros-server.

## Workflow

```
- [ ] 1. Pick the source scene and a 31x2 ONNX
- [ ] 2. Close the Unity editor on unity6.6
- [ ] 3. Call deploy_sentis_scene with confirm: true
- [ ] 4. Read the editor step log and confirm the bind, the camera scripts, the lighting line, debug spheres off, and on a W-course the placement and MuJoCoFloor lines
- [ ] 5. Leave the source scene and ros-server path alone
```

**1. Pick the scene and the graph.** Default source is
`real2sim-home-track-mujoco`. Pass `model` (id or its last 8 characters) when
the user named one, or `onnx_path` for a file already on this host. The default
model is the newest on-disk export for that scene's task whose last dims are
31 and 2. Refuse `obs_dim` other than 31 (an older Real2Sim checkpoint is 34).
Do not copy the zero-weight StreamingAssets stub and do not start a TRAIN job
to produce a file. W-course tasks use `minReverseWheelVel` 6; home, oval and
chicane use -10. The kit scene `w-course-jetracer` maps to
`Mjlab-WCourse-Flat-JetRacer`. The Sentis scene does not keep that kit track.
It builds the training gym at 1 Unity unit per metre: `gym_road.obj`,
`gym_curb_l.obj`, `gym_curb_r.obj` and `gym_grass.obj`, curb boxes from
`centerline.json`, and Goal-1..41 from `goals.json`. The car is scale 1.
Step 4 checks the centerline spawn and the road plane.

**2. Close the editor.** `deploy_sentis_scene` refuses while
`unity6.6/Temp/UnityLockfile` is held. Do not kill an editor the user still
has open unless they asked.

**3. Run the tool.** `confirm: true` is required. Pass `overwrite: true` only
when replacing an existing `*-sentis` scene. The destination name is the
source plus `-sentis`. The tool copies the ONNX, writes `policy.source.txt`,
then runs `BuildSentisScene.Run` in batch mode.

**4. Check the log.** `unity6.6/Logs/sentis-scene-steps.log` (first home-track run: `docs/sentis-home-track-steps.md`) must include
strip of `SimController`, `SentisCarDriver` on the car, `OverheadCameraFit`
on `Main Camera`, `CameraViewSwitcher`, `HudOverlay`, the onnx copy, a
`policy.sentis` write, and a bind line `input ... 31 -> ... 2`. The camera
scripts and the speed overlay are part of every deploy: wheel zoom,
right-drag orbit, middle-click back to the fitted view, P for the on-car
camera, and the top-centre m/s readout (`H` toggles it). A missing
scene or a non-zero editor exit is a failure; read
`unity6.6/Logs/sentis-scene.log` for the compile error. Report the model id,
task, byte size and the zero-obs actions from the bind line.

Every deploy's log must also contain both of these, and the deploy fails if
either is missing:

- Lighting: `lighting: Directional Light` with the light enabled and assigned
  as the sun, and `road normals +Y` when the scene has a road mesh. The gym
  meshes use the lit Standard shader. Normals that point down leave the
  track black under that light.
- Spheres: `debug spheres off`. `CarController` must not instantiate a Sphere
  per lidar hit. That pass runs every physics step and drops the frame rate.
  The policy rays stay in `SentisCarDriver`.

On a W-course destination the same log must also contain these lines, and
the deploy fails if any of them is missing:

- Placement: `placed car at` from `centerline.json` (`spawn_local_m`,
  heading `spawn_yaw_rad`). The base sits at `road_z` 0.03 plus 0.03375 m.
  A y near 4 or 0.59 means the kit track placement is still in use.
- Floor: `MuJoCoFloor y=0.03` and `clearance_m=0.002`. That is the training
  road plane. The gym meshes are visual only; curb boxes named `Curb` are
  what the wheels and the lidar rays hit. A missing floor is the car falling
  through the track. Wheel-curb contact resets the car to the spawn.
- Goals: `goals: Goal-1 green, one at a time, advances on MuJoCo contact`.
  Each gate has a MuJoCo box with contype 0, so it is not a contact and
  cannot stop the car. Overlap with that box makes the next gate green.
  The gate ahead is green and every other gate is grey. A solver time of 0
  is a solid wall on this MuJoCo build.

Home, oval and chicane already get their floor from `Real2SimCourse`. Do not
run this placement or add a second `MuJoCoFloor` on those scenes.

**5. Stop there.** Play is the editor, on the `-sentis` scene. `SentisCarDriver` attaches `OverheadCameraFit` to `Main Camera` (wheel zoom, right-drag orbit, middle-click back to the fitted view), `CameraViewSwitcher` (P toggles the on-car camera), and `HudOverlay` (the real2sim top-centre m/s readout, toggled with H). Those are the display scripts `SimController` added before `RosNode` was removed. `HudOverlay` must not call `ROSConnection.instance`. A player build
loads `policy.sentis` (`OnnxPolicy` prefers it when it cannot import raw
ONNX). Shipping that player is `rebuild_gym_inplace`, a separate request.
The source scene keeps `RosNode`.

## Rules

- Do not edit the source `.unity` file. The clone is a new scene.
- Bind by the contract in `docs/jetracer-onnx-contract.md`: monotonic ray
  order, range divided by 10, miss = 1, `SetControls(-actions[1], actions[0])`.
  Do not pack the Unity `directions` enum or raw SphereCast meters.
- Rays in the player are Unity physics rays from `laser_link`, not MuJoCo
  geom-group casts. Say that when the car's sim and player traces disagree.
- Scene names must end in `-sentis` so `RosBootstrap` does not create
  `ROSConnection`. `--no-ros` is the same switch for a built player.
- Unity runs on the Windows machine, through the lab runner (`sentis`
  capability); with no runner online the tool refuses. `onnx_path` is a path
  on that machine. Do not point this at a GKE replica.
- `confirm: true` overwrites `policy.onnx` in StreamingAssets. Do not do that
  while a player is running from that folder.
