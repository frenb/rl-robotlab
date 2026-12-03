using System;
using System.Collections.Generic;
using Mujoco;
using UnityEngine;

/// <summary>
/// Bridges Unity's <see cref="CarController"/> / <see cref="SimController"/> to the
/// imported MuJoCo JetRacer (<see cref="MjScene"/>, <see cref="MjBody"/>, <see cref="MjFreeJoint"/>,
/// and <see cref="MjActuator"/>s).
///
/// MuJoCo's JetRacer frame uses +X forward, +Y left, +Z up, which MjEngineTool maps to
/// Unity +X forward, +Y up, +Z left. This driver lives on the Unity car wrapper whose
/// +Z (transform.forward) is the car nose, syncing from <see cref="baseLink"/> with a +90 deg
/// yaw offset so CarController, SceneDataPublisher, ClipRecorder, and JetRacerCsiCamera work
/// unchanged.
/// </summary>
public class MuJoCoCarDriver : MonoBehaviour
{
    [Header("MuJoCo References")]
    public MjBody baseLink;
    public MjFreeJoint freeJoint;
    public MjActuator steerLeftActuator;
    public MjActuator steerRightActuator;
    public MjActuator driveLeftActuator;
    public MjActuator driveRightActuator;

    [Header("Control Limits (matching rl_agent/jetracer/tasks)")]
    public float maxSteerRad = 0.2967f; // +/- 17 deg
    public float maxWheelVel = 50.0f;   // rad/s (env_cfgs.py SharedDriveActionCfg scale=50)
    public float minReverseWheelVel = -10.0f;
    public float spawnHeight = 0.03375f; // WHEEL_RADIUS (0.03175) + 0.002 m
    public float carLength = 0.243f;
    public float mujocoTimestep = 0.005f; // matches env_cfgs.py MujocoCfg(timestep=0.005)

    [Header("Crash Detection")]
    [Tooltip("When false, only body/lidar geom contacts with fences count as crashes (like mjlab wall_contact). When true, wheel-fence contacts also count.")]
    public bool wheelFenceContactCountsAsCrash = true;

    public bool HasCrashed { get; private set; }
    public string LastCrashGeom { get; private set; }

    private MjScene _scene;
    private bool _eventsHooked;
    private readonly HashSet<int> _carBodyGeomIds = new HashSet<int>();
    private readonly HashSet<int> _carWheelGeomIds = new HashSet<int>();
    private readonly Dictionary<int, string> _fenceGeomNames = new Dictionary<int, string>();

    private float _steerCtrl;
    private float _driveCtrl;
    private float _forwardSpeed;
    private float _angularSpeed;
    private Vector3 _worldVelocity;

    private bool _pendingReset;
    private Vector3 _pendingPos;
    private Quaternion _pendingRot;

    private static readonly Quaternion UnityToMjYaw = Quaternion.Euler(0f, -90f, 0f);
    private static readonly Quaternion MjToUnityYaw = Quaternion.Euler(0f, 90f, 0f);

    void Awake()
    {
        AutoWireIfNeeded();
    }

    void OnEnable()
    {
        HookSceneEvents();
    }

    void OnDisable()
    {
        UnhookSceneEvents();
    }

    public void AutoWireIfNeeded()
    {
        if (baseLink == null)
        {
            var go = GameObject.Find("base_link");
            if (go != null) baseLink = go.GetComponent<MjBody>();
        }
        if (freeJoint == null && baseLink != null)
            freeJoint = baseLink.GetComponentInChildren<MjFreeJoint>();

        if (steerLeftActuator == null) steerLeftActuator = FindActuator("front_left_steering_joint_act");
        if (steerRightActuator == null) steerRightActuator = FindActuator("front_right_steering_joint_act");
        if (driveLeftActuator == null) driveLeftActuator = FindActuator("rear_left_wheel_joint_act");
        if (driveRightActuator == null) driveRightActuator = FindActuator("rear_right_wheel_joint_act");
    }

    private static MjActuator FindActuator(string actName)
    {
        var all = FindObjectsByType<MjActuator>(FindObjectsSortMode.None);
        foreach (var a in all)
        {
            if (a.name == actName) return a;
        }
        return null;
    }

    private void HookSceneEvents()
    {
        if (_eventsHooked) return;
        _scene = FindFirstObjectByType<MjScene>();
        if (_scene == null) _scene = MjScene.Instance;
        if (_scene == null) return;

        _scene.postInitEvent += OnPostInit;
        _scene.preUpdateEvent += OnPreUpdate;
        _scene.postUpdateEvent += OnPostUpdate;
        _eventsHooked = true;
    }

    private void UnhookSceneEvents()
    {
        if (!_eventsHooked || _scene == null) return;
        _scene.postInitEvent -= OnPostInit;
        _scene.preUpdateEvent -= OnPreUpdate;
        _scene.postUpdateEvent -= OnPostUpdate;
        _eventsHooked = false;
    }

    private unsafe void OnPostInit(object sender, MjStepArgs e)
    {
        if (e.model != null && mujocoTimestep > 1e-6f)
        {
            e.model->opt.timestep = mujocoTimestep;
        }
        AutoWireIfNeeded();
        RebuildGeomLookup();
        if (_pendingReset)
        {
            _pendingReset = false;
            ApplyResetUnsafe(e.model, e.data, _pendingPos, _pendingRot);
        }
        SyncWrapperTransform();
        ReadVelocityUnsafe(e.data);
    }

    private void RebuildGeomLookup()
    {
        _carBodyGeomIds.Clear();
        _carWheelGeomIds.Clear();
        _fenceGeomNames.Clear();

        if (baseLink != null)
        {
            foreach (var g in baseLink.GetComponentsInChildren<MjGeom>(true))
            {
                if (g.MujocoId < 0) continue;
                if (g.name.Contains("wheel_collision"))
                    _carWheelGeomIds.Add(g.MujocoId);
                else if (g.name.Contains("collision"))
                    _carBodyGeomIds.Add(g.MujocoId);
            }
        }

        foreach (var g in FindObjectsByType<MjGeom>(FindObjectsSortMode.None))
        {
            if (g.MujocoId < 0) continue;
            if (g.gameObject.name.Contains("Curb") || g.gameObject.name.Contains("Rail"))
                _fenceGeomNames[g.MujocoId] = g.gameObject.name;
        }

        Debug.Log($"[MuJoCoCarDriver] Bound {_carBodyGeomIds.Count} body geoms, " +
                  $"{_carWheelGeomIds.Count} wheel geoms, {_fenceGeomNames.Count} fence geoms.");
    }

    /// <summary>
    /// Called by <see cref="CarController.FixedUpdate"/>.
    /// <paramref name="steerInput"/> is Unity normalized steering in [-1, 1] (+ = right turn);
    /// <paramref name="accelInput"/> is normalized throttle/brake in [-1, 1].
    /// </summary>
    public void SetControls(float steerInput, float accelInput)
    {
        // MuJoCo steering joints rotate around +Z (up): +angle turns LEFT, -angle turns RIGHT.
        // Unity CarController uses +steerInput = RIGHT turn.
        _steerCtrl = Mathf.Clamp(-steerInput * maxSteerRad, -maxSteerRad, maxSteerRad);
        _driveCtrl = Mathf.Clamp(accelInput * maxWheelVel, minReverseWheelVel, maxWheelVel);

        if (steerLeftActuator != null) steerLeftActuator.Control = _steerCtrl;
        if (steerRightActuator != null) steerRightActuator.Control = _steerCtrl;
        if (driveLeftActuator != null) driveLeftActuator.Control = _driveCtrl;
        if (driveRightActuator != null) driveRightActuator.Control = _driveCtrl;
    }

    public float GetForwardSpeed() => _forwardSpeed;
    public float GetAngularVelocity() => _angularSpeed;
    public Vector3 GetWorldVelocity() => _worldVelocity;

    public unsafe void ResetPose(Vector3 unityPos, Quaternion unityRot)
    {
        HasCrashed = false;
        LastCrashGeom = null;
        _steerCtrl = 0f;
        _driveCtrl = 0f;
        _forwardSpeed = 0f;
        _angularSpeed = 0f;
        SetControls(0f, 0f);

        HookSceneEvents();
        if (_scene == null || _scene.Model == null || _scene.Data == null)
        {
            // MjScene.Start() hasn't compiled the model yet: move base_link in scene space now
            // and re-apply cleanly inside OnPostInit.
            _pendingReset = true;
            _pendingPos = unityPos;
            _pendingRot = unityRot;
            transform.SetPositionAndRotation(unityPos, unityRot);
            if (baseLink != null)
                baseLink.transform.SetPositionAndRotation(unityPos, unityRot * UnityToMjYaw);
            return;
        }

        ApplyResetUnsafe(_scene.Model, _scene.Data, unityPos, unityRot);
    }

    private unsafe void ApplyResetUnsafe(
        MujocoLib.mjModel_* model, MujocoLib.mjData_* data, Vector3 unityPos, Quaternion unityRot)
    {
        if (model == null || data == null || freeJoint == null) return;

        MujocoLib.mj_resetData(model, data);
        for (int i = 0; i < (int)model->nu; i++) data->ctrl[i] = 0.0;

        int qposAddr = freeJoint.QposAddress;
        MjEngineTool.SetMjVector3(&data->qpos[qposAddr], unityPos);
        MjEngineTool.SetMjQuaternion(&data->qpos[qposAddr + 3], unityRot * UnityToMjYaw);

        MujocoLib.mj_forward(model, data);
        _scene.SyncUnityToMjState();
        SyncWrapperTransform();
        ReadVelocityUnsafe(data);
        Physics.SyncTransforms();
    }

    private unsafe void OnPreUpdate(object sender, MjStepArgs e)
    {
        if (e.model == null || e.data == null) return;

        ApplyCtrlUnsafe(e.data, steerLeftActuator, _steerCtrl);
        ApplyCtrlUnsafe(e.data, steerRightActuator, _steerCtrl);
        ApplyCtrlUnsafe(e.data, driveLeftActuator, _driveCtrl);
        ApplyCtrlUnsafe(e.data, driveRightActuator, _driveCtrl);

        // Match Unity FixedUpdate dt (default 0.02s) with MuJoCo's timestep (0.005s => 4 substeps).
        // MjScene.FixedUpdate calls StepScene() once right after preUpdateEvent, so run (substeps - 1) here.
        double dtMj = e.model->opt.timestep;
        int substeps = dtMj > 1e-6 ? Mathf.Max(1, Mathf.RoundToInt((float)(Time.fixedDeltaTime / dtMj))) : 1;
        for (int i = 0; i < substeps - 1; i++)
        {
            MujocoLib.mj_step(e.model, e.data);
            CheckFenceContactsUnsafe(e.data);
        }
    }

    private unsafe void OnPostUpdate(object sender, MjStepArgs e)
    {
        if (e.model == null || e.data == null) return;
        CheckFenceContactsUnsafe(e.data);
        SyncWrapperTransform();
        ReadVelocityUnsafe(e.data);
    }

    private static unsafe void ApplyCtrlUnsafe(MujocoLib.mjData_* data, MjActuator act, float value)
    {
        if (act != null && act.MujocoId >= 0)
        {
            act.Control = value;
            data->ctrl[act.MujocoId] = value;
        }
    }

    private void SyncWrapperTransform()
    {
        if (baseLink == null) return;
        transform.SetPositionAndRotation(
            baseLink.transform.position,
            baseLink.transform.rotation * MjToUnityYaw);
    }

    private unsafe void ReadVelocityUnsafe(MujocoLib.mjData_* data)
    {
        if (data == null || freeJoint == null || freeJoint.DofAddress < 0) return;
        int dof = freeJoint.DofAddress;
        Vector3 worldVel = MjEngineTool.UnityVector3(&data->qvel[dof]);
        _worldVelocity = worldVel;
        _forwardSpeed = Vector3.Dot(worldVel, transform.forward);

        float wx = (float)data->qvel[dof + 3];
        float wy = (float)data->qvel[dof + 4];
        float wz = (float)data->qvel[dof + 5];
        _angularSpeed = Mathf.Sqrt(wx * wx + wy * wy + wz * wz);
    }

    private unsafe void CheckFenceContactsUnsafe(MujocoLib.mjData_* data)
    {
        if (HasCrashed || data == null) return;
        int ncon = data->ncon;
        for (int i = 0; i < ncon; i++)
        {
            MujocoLib.mjContact_* c = &data->contact[i];
            int g1 = c->geom1;
            int g2 = c->geom2;
            if (IsCarFencePair(g1, g2, out string fenceName))
            {
                HasCrashed = true;
                LastCrashGeom = fenceName;
                Debug.LogWarning($"[CRASH] MuJoCo contact with '{fenceName}' at car pos={transform.position}");
                return;
            }
        }
    }

    private bool IsCarFencePair(int g1, int g2, out string fenceName)
    {
        if (IsCarGeom(g1) && _fenceGeomNames.TryGetValue(g2, out fenceName)) return true;
        if (IsCarGeom(g2) && _fenceGeomNames.TryGetValue(g1, out fenceName)) return true;
        fenceName = null;
        return false;
    }

    private bool IsCarGeom(int geomId)
    {
        if (_carBodyGeomIds.Contains(geomId)) return true;
        return wheelFenceContactCountsAsCrash && _carWheelGeomIds.Contains(geomId);
    }
}
