(() => {
  const HOT_CITIES = [
    "北京", "上海", "广州", "深圳", "杭州", "成都",
    "武汉", "南京", "西安", "重庆", "郑州", "长沙",
    "苏州", "天津", "青岛", "厦门"
  ];

  const BUCKET_COLORS = {
    "<=1h": "#059669",
    "1-2h": "#0891b2",
    "2-3h": "#2563eb",
    "3-5h": "#d97706",
    "5-8h": "#dc2626",
    "8h+": "#7c3aed"
  };

  const state = {
    mode: "api", // api | static
    stopShards: 32,
    dataVersion: "",
    cities: [],
    citiesByIndex: [],
    cityMap: new Map(),
    originCache: new Map(),
    stopShardCache: new Map(),
    originCity: "北京",
    maxMinutes: 180,
    category: "all", // all | highspeed | regular
    selectedTypes: new Set(["G", "D", "C", "S", "Z", "N", "V", "O"]),
    departWindow: "",
    destFilter: "",
    sortBy: "duration",
    showLines: true,
    showLabels: true,
    reachableData: null,
    selectedDestCity: null,
    drawerDirection: "outbound", // outbound | return
    drawerBypassFilters: false,
    drawerTrains: [],
    drawerCategory: "all",
    drawerSort: "duration",
    drawerStationFilter: "",
    activeTrainRoute: null, // array of [lng, lat] for highlighted train
    mapChart: null,
    geoLoaded: false,
    abortReachable: null,
    abortTrains: null,
    abortProbe: null,
    justFocusedOrigin: false,
    isComposingOrigin: false,
    dropdownIndex: -1,
    dropdownItems: []
  };

  const el = {
    citySearchInput: document.getElementById("citySearchInput"),
    clearCityBtn: document.getElementById("clearCityBtn"),
    cityDropdown: document.getElementById("cityDropdown"),
    originStationsHint: document.getElementById("originStationsHint"),
    hotCities: document.getElementById("hotCities"),
    durationSlider: document.getElementById("durationSlider"),
    durationReadout: document.getElementById("durationReadout"),
    durationPresets: document.getElementById("durationPresets"),
    categoryControl: document.getElementById("categoryControl"),
    toggleAdvancedBtn: document.getElementById("toggleAdvancedBtn"),
    advancedFilters: document.getElementById("advancedFilters"),
    typeCheckboxes: document.getElementById("typeCheckboxes"),
    departWindowSelect: document.getElementById("departWindowSelect"),
    destFilterInput: document.getElementById("destFilterInput"),
    sortSelect: document.getElementById("sortSelect"),
    listMetaBar: document.getElementById("listMetaBar"),
    destinationList: document.getElementById("destinationList"),
    statTotal: document.getElementById("statTotal"),
    statHs: document.getElementById("statHs"),
    statReg: document.getElementById("statReg"),
    statProvinces: document.getElementById("statProvinces"),
    metaBadge: document.getElementById("metaBadge"),
    metaText: document.getElementById("metaText"),
    mapContainer: document.getElementById("mapContainer"),
    mapLoading: document.getElementById("mapLoading"),
    btnFocusReachable: document.getElementById("btnFocusReachable"),
    btnResetChina: document.getElementById("btnResetChina"),
    btnToggleLines: document.getElementById("btnToggleLines"),
    btnToggleLabels: document.getElementById("btnToggleLabels"),
    detailDrawer: document.getElementById("detailDrawer"),
    drawerFromCity: document.getElementById("drawerFromCity"),
    drawerToCity: document.getElementById("drawerToCity"),
    drawerDirectionBadge: document.getElementById("drawerDirectionBadge"),
    drawerSummary: document.getElementById("drawerSummary"),
    btnToggleReturn: document.getElementById("btnToggleReturn"),
    btnSwitchOrigin: document.getElementById("btnSwitchOrigin"),
    btnCloseDrawer: document.getElementById("btnCloseDrawer"),
    drawerStationFilter: document.getElementById("drawerStationFilter"),
    drawerSortSelect: document.getElementById("drawerSortSelect"),
    drawerTypePills: document.getElementById("drawerTypePills"),
    drawerTrainList: document.getElementById("drawerTrainList")
  };

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDuration(minutes) {
    if (minutes == null || Number.isNaN(minutes)) return "-";
    const m = Math.round(minutes);
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (h === 0) return `${rem}分钟`;
    if (rem === 0) return `${h}小时`;
    return `${h}小时${rem}分`;
  }

  function formatDurationCompact(minutes) {
    if (minutes == null || Number.isNaN(minutes)) return "-";
    const m = Math.round(minutes);
    const h = Math.floor(m / 60);
    const rem = m % 60;
    if (h === 0) return `${rem}m`;
    if (rem === 0) return `${h}h`;
    return `${h}h${String(rem).padStart(2, "0")}m`;
  }

  function getBucketColor(minutes) {
    if (minutes <= 60) return BUCKET_COLORS["<=1h"];
    if (minutes <= 120) return BUCKET_COLORS["1-2h"];
    if (minutes <= 180) return BUCKET_COLORS["2-3h"];
    if (minutes <= 300) return BUCKET_COLORS["3-5h"];
    if (minutes <= 480) return BUCKET_COLORS["5-8h"];
    return BUCKET_COLORS["8h+"];
  }

  function debounce(fn, wait) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  }

  async function apiGet(path, signal, extraOpts = {}) {
    const resp = await fetch(path, { signal, ...extraOpts });
    if (!resp.ok) {
      let msg = `请求失败 (${resp.status})`;
      try {
        const body = await resp.json();
        if (body.error) msg = body.error;
      } catch (_) {}
      throw new Error(msg);
    }
    return resp.json();
  }

  function haversineKm(lat1, lng1, lat2, lng2) {
    const r = 6371.0;
    const toRad = Math.PI / 180;
    const p1 = lat1 * toRad;
    const p2 = lat2 * toRad;
    const dp = (lat2 - lat1) * toRad;
    const dl = (lng2 - lng1) * toRad;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return r * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function fmtTod(tod) {
    const m = ((tod % 1440) + 1440) % 1440;
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  }

  function parseHhmmToMin(val) {
    if (!val) return null;
    const parts = val.trim().split(":");
    if (parts.length !== 2) return null;
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 24 || m < 0 || m >= 60) return null;
    return h * 60 + m;
  }

  function getTimeBucket(minutes) {
    if (minutes <= 60) return "<=1h";
    if (minutes <= 120) return "1-2h";
    if (minutes <= 180) return "2-3h";
    if (minutes <= 300) return "3-5h";
    if (minutes <= 480) return "5-8h";
    return "8h+";
  }

  function fnv1aShard(tripId, numShards) {
    let h = 0x811c9dc5;
    for (let i = 0; i < tripId.length; i++) {
      const code = tripId.charCodeAt(i);
      if (code < 0x80) {
        h ^= code;
        h = Math.imul(h, 0x01000193) >>> 0;
      } else {
        const bytes = new TextEncoder().encode(tripId[i]);
        for (const b of bytes) {
          h ^= b;
          h = Math.imul(h, 0x01000193) >>> 0;
        }
      }
    }
    return h % numShards;
  }

  function staticUrl(relPath) {
    if (!state.dataVersion) return relPath;
    const sep = relPath.includes("?") ? "&" : "?";
    return `${relPath}${sep}v=${encodeURIComponent(state.dataVersion)}`;
  }

  async function loadStaticOrigin(cityName, signal) {
    if (state.originCache.has(cityName)) {
      return state.originCache.get(cityName);
    }
    const cityMeta = state.cityMap.get(cityName);
    if (!cityMeta || !cityMeta.key) {
      throw new Error(`未找到出发城市：${cityName}`);
    }
    const data = await apiGet(staticUrl(`./static-data/origins/${cityMeta.key}.json`), signal);
    state.originCache.set(cityName, data);
    return data;
  }

  async function loadStaticStopShard(shardId) {
    if (state.stopShardCache.has(shardId)) {
      return state.stopShardCache.get(shardId);
    }
    const shardName = String(shardId).padStart(2, "0");
    const data = await apiGet(staticUrl(`./static-data/stops/${shardName}.json`));
    state.stopShardCache.set(shardId, data);
    return data;
  }

  function compileSegmentFilter(query) {
    const maxMin = query.max_minutes ? Number(query.max_minutes) : 0;
    const typeList = query.types
      ? query.types.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)
      : null;
    const typeSet = typeList && typeList.length > 0 && typeList.length < 8 ? new Set(typeList) : null;
    const cat = !typeSet && (query.category === "highspeed" || query.category === "regular") ? query.category : null;
    const depFromMin = parseHhmmToMin(query.dep_from);
    const depToMin = parseHhmmToMin(query.dep_to);

    return (seg, typesTable) => {
      // seg: [toIdx, tripIdx, fromStIdx, toStIdx, typeIdx, isHs, fromSeq, toSeq, depTod, arrTod, durMin, dayDiff, stopsBetween]
      if (maxMin > 0 && seg[10] > maxMin) return false;
      if (typeSet && !typeSet.has(typesTable[seg[4]])) return false;
      if (cat === "highspeed" && seg[5] !== 1) return false;
      if (cat === "regular" && seg[5] !== 0) return false;
      if (depFromMin !== null && seg[8] < depFromMin) return false;
      if (depToMin !== null && seg[8] > depToMin) return false;
      return true;
    };
  }

  async function fetchReachable(queryObj, signal) {
    if (state.mode === "api") {
      const qs = new URLSearchParams(queryObj);
      return apiGet(`./api/reachable?${qs.toString()}`, signal);
    }

    const bundle = await loadStaticOrigin(queryObj.city, signal);
    const matchSeg = compileSegmentFilter(queryObj);
    const typesTable = bundle.types;
    const stNames = bundle.st;
    const trTable = bundle.tr;
    const origin = bundle.origin;
    const oLat = origin.lat;
    const oLng = origin.lng;

    const agg = new Map();
    for (const seg of bundle.segs) {
      if (!matchSeg(seg, typesTable)) continue;
      const toIdx = seg[0];
      const tripPair = trTable[seg[1]];
      const tripId = tripPair[0];
      const trainCode = tripPair[1];
      const trainType = typesTable[seg[4]];
      const cat = seg[5] === 1 ? "highspeed" : "regular";
      const dur = seg[10];

      let entry = agg.get(toIdx);
      if (!entry) {
        entry = {
          min_minutes: dur,
          hs_min_minutes: cat === "highspeed" ? dur : null,
          reg_min_minutes: cat === "regular" ? dur : null,
          trips_all: new Set([tripId]),
          trips_hs: cat === "highspeed" ? new Set([tripId]) : new Set(),
          trips_reg: cat === "regular" ? new Set([tripId]) : new Set(),
          fastest_train: {
            train_code: trainCode,
            train_type: trainType,
            category: cat,
            from_station: stNames[seg[2]],
            to_station: stNames[seg[3]],
            depart_time: fmtTod(seg[8]),
            arrive_time: fmtTod(seg[9]),
            duration_minutes: dur,
            day_diff: seg[11]
          }
        };
        agg.set(toIdx, entry);
      } else {
        entry.trips_all.add(tripId);
        if (cat === "highspeed") {
          entry.trips_hs.add(tripId);
          if (entry.hs_min_minutes === null || dur < entry.hs_min_minutes) {
            entry.hs_min_minutes = dur;
          }
        } else {
          entry.trips_reg.add(tripId);
          if (entry.reg_min_minutes === null || dur < entry.reg_min_minutes) {
            entry.reg_min_minutes = dur;
          }
        }
        if (dur < entry.min_minutes) {
          entry.min_minutes = dur;
          entry.fastest_train = {
            train_code: trainCode,
            train_type: trainType,
            category: cat,
            from_station: stNames[seg[2]],
            to_station: stNames[seg[3]],
            depart_time: fmtTod(seg[8]),
            arrive_time: fmtTod(seg[9]),
            duration_minutes: dur,
            day_diff: seg[11]
          };
        }
      }
    }

    const destinations = [];
    const provinces = new Set();
    let hsDests = 0;
    let regDests = 0;

    for (const [toIdx, entry] of agg.entries()) {
      const destInfo = state.citiesByIndex[toIdx];
      if (!destInfo) continue;
      if (destInfo.province) provinces.add(destInfo.province);
      if (entry.hs_min_minutes !== null) hsDests += 1;
      if (entry.reg_min_minutes !== null) regDests += 1;

      const distKm =
        oLat != null && oLng != null && destInfo.lat != null && destInfo.lng != null
          ? Math.round(haversineKm(oLat, oLng, destInfo.lat, destInfo.lng) * 10) / 10
          : null;

      destinations.push({
        city: destInfo.name,
        province: destInfo.province,
        pinyin: destInfo.pinyin,
        lat: destInfo.lat,
        lng: destInfo.lng,
        distance_km: distKm,
        min_minutes: entry.min_minutes,
        hs_min_minutes: entry.hs_min_minutes,
        reg_min_minutes: entry.reg_min_minutes,
        train_count: entry.trips_all.size,
        hs_train_count: entry.trips_hs.size,
        reg_train_count: entry.trips_reg.size,
        time_bucket: getTimeBucket(entry.min_minutes),
        fastest_train: entry.fastest_train
      });
    }

    destinations.sort(
      (a, b) => a.min_minutes - b.min_minutes || b.train_count - a.train_count || a.city.localeCompare(b.city)
    );

    const fastest = destinations.length
      ? { city: destinations[0].city, min_minutes: destinations[0].min_minutes }
      : null;
    let farthest = null;
    for (const d of destinations) {
      if (d.distance_km != null && (!farthest || d.distance_km > farthest.distance_km)) {
        farthest = { city: d.city, distance_km: d.distance_km, min_minutes: d.min_minutes };
      }
    }

    return {
      origin,
      summary: {
        total_destinations: destinations.length,
        highspeed_destinations: hsDests,
        regular_destinations: regDests,
        provinces_count: provinces.size,
        fastest_destination: fastest,
        farthest_destination: farthest
      },
      destinations
    };
  }

  async function fetchTrains(queryObj, signal) {
    if (state.mode === "api") {
      const qs = new URLSearchParams(queryObj);
      return apiGet(`./api/trains?${qs.toString()}`, signal);
    }

    const destMeta = state.cityMap.get(queryObj.to_city);
    if (!destMeta) throw new Error("出发或目的城市不存在");

    const bundle = await loadStaticOrigin(queryObj.from_city, signal);
    const matchSeg = compileSegmentFilter(queryObj);
    const typesTable = bundle.types;
    const stNames = bundle.st;
    const trTable = bundle.tr;
    const targetIdx = destMeta.idx;

    const trains = [];
    for (const seg of bundle.segs) {
      if (seg[0] !== targetIdx || !matchSeg(seg, typesTable)) continue;
      const tripPair = trTable[seg[1]];
      trains.push({
        trip_id: tripPair[0],
        train_code: tripPair[1],
        train_type: typesTable[seg[4]],
        category: seg[5] === 1 ? "highspeed" : "regular",
        from_seq: seg[6],
        to_seq: seg[7],
        from_station: stNames[seg[2]],
        to_station: stNames[seg[3]],
        depart_minutes: seg[8],
        arrive_minutes: seg[9],
        depart_time: fmtTod(seg[8]),
        arrive_time: fmtTod(seg[9]),
        duration_minutes: seg[10],
        day_diff: seg[11],
        stops_between: seg[12]
      });
    }

    trains.sort(
      (a, b) =>
        a.duration_minutes - b.duration_minutes ||
        a.depart_minutes - b.depart_minutes ||
        a.train_code.localeCompare(b.train_code)
    );

    const o = bundle.origin;
    const distKm =
      o.lat != null && o.lng != null && destMeta.lat != null && destMeta.lng != null
        ? Math.round(haversineKm(o.lat, o.lng, destMeta.lat, destMeta.lng) * 10) / 10
        : null;

    return {
      from_city: queryObj.from_city,
      to_city: queryObj.to_city,
      distance_km: distKm,
      count: trains.length,
      trains
    };
  }

  async function fetchTrainStops(tripId) {
    if (state.mode === "api") {
      return apiGet(`./api/train_stops?trip_id=${encodeURIComponent(tripId)}`);
    }
    const shardId = fnv1aShard(tripId, state.stopShards || 32);
    const shard = await loadStaticStopShard(shardId);
    const rec = shard[tripId];
    if (!rec) {
      throw new Error(`未找到车次：${tripId}`);
    }
    return {
      trip_id: tripId,
      train_code: rec.c,
      train_type: rec.t,
      category: rec.cat,
      origin_station: rec.o,
      dest_station: rec.d,
      stops: (rec.s || []).map((row) => ({
        seq: row[0],
        station_name: row[1],
        city_name: row[2],
        arrive_time: row[3],
        depart_time: row[4],
        stay_minutes: row[5],
        day_diff: row[6],
        lat: row[7],
        lng: row[8]
      }))
    };
  }

  function renderHotCities() {
    const available = HOT_CITIES.filter((c) => state.cityMap.has(c));
    el.hotCities.innerHTML = available
      .map(
        (city) =>
          `<button type="button" class="hot-city-btn${city === state.originCity ? " active" : ""}" data-city="${escapeHtml(city)}">${escapeHtml(city)}</button>`
      )
      .join("");
  }

  function updateDurationUI() {
    if (state.maxMinutes <= 0) {
      el.durationReadout.textContent = "不限时长";
    } else {
      el.durationReadout.textContent = `${formatDuration(state.maxMinutes)}以内`;
      el.durationSlider.value = String(Math.min(1440, Math.max(30, state.maxMinutes)));
    }
    el.durationPresets.querySelectorAll(".chip").forEach((btn) => {
      const val = Number(btn.dataset.minutes);
      btn.classList.toggle("active", val === state.maxMinutes);
    });
  }

  function syncTypeCheckboxesFromCategory(cat) {
    const hsSet = new Set(["G", "D", "C", "S"]);
    const regSet = new Set(["Z", "N", "V", "O"]);
    state.selectedTypes.clear();
    if (cat === "all") {
      [...hsSet, ...regSet].forEach((t) => state.selectedTypes.add(t));
    } else if (cat === "highspeed") {
      hsSet.forEach((t) => state.selectedTypes.add(t));
    } else {
      regSet.forEach((t) => state.selectedTypes.add(t));
    }
    el.typeCheckboxes.querySelectorAll("input[type='checkbox']").forEach((cb) => {
      cb.checked = state.selectedTypes.has(cb.value);
    });
  }

  function syncCategoryButtonsFromTypes() {
    const hsSet = ["G", "D", "C", "S"];
    const regSet = ["Z", "N", "V", "O"];
    const allHs = hsSet.every((t) => state.selectedTypes.has(t));
    const allReg = regSet.every((t) => state.selectedTypes.has(t));
    const anyHs = hsSet.some((t) => state.selectedTypes.has(t));
    const anyReg = regSet.some((t) => state.selectedTypes.has(t));

    if (allHs && allReg) state.category = "all";
    else if (allHs && !anyReg) state.category = "highspeed";
    else if (allReg && !anyHs) state.category = "regular";
    else state.category = "custom";

    el.categoryControl.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.category === state.category);
    });
  }

  function applyActiveFilters(query, includeMaxMinutes = true) {
    if (includeMaxMinutes && state.maxMinutes > 0) {
      query.max_minutes = String(state.maxMinutes);
    }
    if (state.selectedTypes.size > 0 && state.selectedTypes.size < 8) {
      if (state.category === "highspeed" || state.category === "regular") {
        query.category = state.category;
      } else {
        query.types = [...state.selectedTypes].join(",");
      }
    } else if (state.category === "highspeed" || state.category === "regular") {
      query.category = state.category;
    }
    if (state.departWindow) {
      const [depFrom, depTo] = state.departWindow.split("-");
      if (depFrom) query.dep_from = depFrom;
      if (depTo) query.dep_to = depTo;
    }
    return query;
  }

  function buildQueryParams() {
    return applyActiveFilters({ city: state.originCity }, true);
  }

  async function loadReachable({ autoCloseDrawer = true } = {}) {
    if (!state.originCity) return;
    if (state.abortReachable) state.abortReachable.abort();
    const controller = new AbortController();
    state.abortReachable = controller;

    el.mapLoading.hidden = false;
    if (autoCloseDrawer) {
      closeDrawer();
    }

    try {
      const query = buildQueryParams();
      const data = await fetchReachable(query, controller.signal);
      state.reachableData = data;
      state.activeTrainRoute = null;

      updateOriginHeader(data.origin);
      updateTopStats(data.summary);
      renderDestinationList();
      renderMap();

      if (!autoCloseDrawer && state.selectedDestCity) {
        state.drawerBypassFilters = false;
        loadTrainsForDestination(state.selectedDestCity);
      }
    } catch (err) {
      if (err.name === "AbortError") return;
      el.destinationList.innerHTML = `<div class="empty-state">查询出错：${escapeHtml(err.message)}</div>`;
    } finally {
      if (state.abortReachable === controller) {
        el.mapLoading.hidden = true;
      }
    }
  }

  function updateOriginHeader(origin) {
    if (!origin) return;
    el.citySearchInput.value = origin.name;
    el.clearCityBtn.hidden = false;
    const stationNames = (origin.stations || []).map((s) => s.name);
    if (stationNames.length > 0) {
      const shown = stationNames.slice(0, 4).join(" / ");
      const extra = stationNames.length > 4 ? ` 等${stationNames.length}站` : "";
      el.originStationsHint.textContent = `${shown}${extra}`;
      el.originStationsHint.title = stationNames.join("、");
    } else {
      el.originStationsHint.textContent = "";
    }
    renderHotCities();
  }

  function updateTopStats(summary) {
    if (!summary) return;
    el.statTotal.textContent = summary.total_destinations ?? 0;
    el.statHs.textContent = summary.highspeed_destinations ?? 0;
    el.statReg.textContent = summary.regular_destinations ?? 0;
    el.statProvinces.textContent = summary.provinces_count ?? 0;
  }

  function getFilteredSortedDestinations() {
    const raw = state.reachableData?.destinations || [];
    const { qCompact, qCity } = normalizeSearch(state.destFilter);
    const filtered = qCompact
      ? raw.filter(
          (d) =>
            d.city.toLowerCase().includes(qCity) ||
            (d.province || "").toLowerCase().includes(qCity) ||
            (d.pinyin || "").toLowerCase().includes(qCompact)
        )
      : [...raw];

    filtered.sort((a, b) => {
      switch (state.sortBy) {
        case "trains":
          return b.train_count - a.train_count || a.min_minutes - b.min_minutes;
        case "hs_duration": {
          const ah = a.hs_min_minutes ?? 1e9;
          const bh = b.hs_min_minutes ?? 1e9;
          return ah - bh || a.min_minutes - b.min_minutes;
        }
        case "reg_duration": {
          const ar = a.reg_min_minutes ?? 1e9;
          const br = b.reg_min_minutes ?? 1e9;
          return ar - br || a.min_minutes - b.min_minutes;
        }
        case "distance":
          return (b.distance_km ?? 0) - (a.distance_km ?? 0);
        case "duration":
        default:
          return a.min_minutes - b.min_minutes || b.train_count - a.train_count;
      }
    });
    return filtered;
  }

  function renderDestinationList() {
    const list = getFilteredSortedDestinations();
    const total = state.reachableData?.destinations?.length || 0;
    const summary = state.reachableData?.summary;

    if (total === 0) {
      el.listMetaBar.innerHTML = `<span>当前条件下暂无直达城市</span>`;
      el.destinationList.innerHTML = `<div class="empty-state">未找到符合条件的直达目的地。<br/>试试拉长最大行程时间，或放宽车次类型 / 出发时段筛选。</div>`;
      return;
    }

    const fastestText = summary?.fastest_destination
      ? `最快：${escapeHtml(summary.fastest_destination.city)} (${formatDurationCompact(summary.fastest_destination.min_minutes)})`
      : "";
    el.listMetaBar.innerHTML = `
      <span>显示 <strong>${list.length}</strong> / ${total} 个可达城市</span>
      <span>${fastestText}</span>
    `;

    if (list.length === 0) {
      renderEmptyFilterState();
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const d of list) {
      const card = document.createElement("div");
      card.className = `dest-item${d.city === state.selectedDestCity ? " selected" : ""}`;
      card.dataset.city = d.city;

      const color = getBucketColor(d.min_minutes);
      const hsBadge =
        d.hs_min_minutes != null
          ? `<span class="mode-badge mode-badge-hs">高铁 ${formatDurationCompact(d.hs_min_minutes)} · ${d.hs_train_count}趟</span>`
          : "";
      const regBadge =
        d.reg_min_minutes != null
          ? `<span class="mode-badge mode-badge-reg">普速 ${formatDurationCompact(d.reg_min_minutes)} · ${d.reg_train_count}趟</span>`
          : "";
      const ft = d.fastest_train;
      const distText = d.distance_km != null ? `${Math.round(d.distance_km)}km` : "";

      card.innerHTML = `
        <div class="dest-row-top">
          <div class="dest-title">
            <span class="bucket-dot" style="background:${color}"></span>
            <span class="dest-name">${escapeHtml(d.city)}</span>
            ${d.province ? `<span class="dest-prov">${escapeHtml(d.province)}</span>` : ""}
          </div>
          <span class="dest-min-time" style="color:${color}">${formatDuration(d.min_minutes)}</span>
        </div>
        <div class="dest-row-mid">${hsBadge}${regBadge}</div>
        <div class="dest-row-bot">
          <span>最快 ${escapeHtml(ft.train_code)} · ${escapeHtml(ft.from_station)}→${escapeHtml(ft.to_station)} (${escapeHtml(ft.depart_time)}发)</span>
          <span>${distText}</span>
        </div>
      `;

      card.addEventListener("click", () => selectDestination(d.city));
      fragment.appendChild(card);
    }

    el.destinationList.innerHTML = "";
    el.destinationList.appendChild(fragment);
  }

  async function initMap() {
    if (!window.echarts) {
      el.mapContainer.innerHTML = `<div class="empty-state">ECharts 脚本未能加载，请检查本地资源。</div>`;
      return;
    }
    try {
      const geoJson = await apiGet("./vendor/china.json");
      echarts.registerMap("china", geoJson);
      state.geoLoaded = true;
      state.mapChart = echarts.init(el.mapContainer);

      state.mapChart.on("click", (params) => {
        if (params.seriesName === "可达城市" && params.data?.city) {
          selectDestination(params.data.city);
        }
      });

      window.addEventListener("resize", () => {
        state.mapChart?.resize();
      });
    } catch (err) {
      el.mapContainer.innerHTML = `<div class="empty-state">地图底图加载失败：${escapeHtml(err.message)}</div>`;
    }
  }

  function computeGeoView(focusReachable = false) {
    if (!focusReachable || !state.reachableData?.origin) {
      return { center: [104.5, 36.2], zoom: 1.22 };
    }
    const origin = state.reachableData.origin;
    const pts = [];
    if (origin.lng != null && origin.lat != null) {
      pts.push([origin.lng, origin.lat]);
    }
    for (const d of state.reachableData.destinations || []) {
      if (d.lng != null && d.lat != null) {
        pts.push([d.lng, d.lat]);
      }
    }
    if (pts.length <= 1) {
      return { center: pts[0] || [104.5, 36.2], zoom: 3.2 };
    }
    let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
    for (const [lng, lat] of pts) {
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    const spanLng = Math.max(2.2, maxLng - minLng);
    const spanLat = Math.max(1.8, maxLat - minLat);
    const zoomLng = 50 / spanLng;
    const zoomLat = 32 / spanLat;
    const zoom = Math.max(1.22, Math.min(6.5, Math.min(zoomLng, zoomLat) * 0.85));
    return {
      center: [(minLng + maxLng) / 2, (minLat + maxLat) / 2],
      zoom
    };
  }

  function renderMap({ recenter = null } = {}) {
    if (!state.mapChart || !state.geoLoaded || !state.reachableData) return;

    const origin = state.reachableData.origin;
    const destinations = (state.reachableData.destinations || []).filter(
      (d) => d.lng != null && d.lat != null
    );

    const originValid = origin && origin.lng != null && origin.lat != null;
    const showLineLimit = 180;

    // Limit lines to closest/fastest destinations if huge count to keep map crisp
    const linesData =
      state.showLines && originValid
        ? destinations.slice(0, showLineLimit).map((d) => ({
            fromName: origin.name,
            toName: d.city,
            coords: [
              [origin.lng, origin.lat],
              [d.lng, d.lat]
            ],
            lineStyle: {
              color: getBucketColor(d.min_minutes),
              width: d.city === state.selectedDestCity ? 2.8 : 1.15,
              opacity: d.city === state.selectedDestCity ? 0.92 : 0.32,
              curveness: 0.16
            }
          }))
        : [];

    const scatterData = destinations.map((d) => {
      const isSelected = d.city === state.selectedDestCity;
      const color = getBucketColor(d.min_minutes);
      const size = Math.min(18, Math.max(7, 6 + Math.log2(d.train_count + 1) * 1.9));
      return {
        name: d.city,
        city: d.city,
        value: [d.lng, d.lat, d.min_minutes],
        dest: d,
        symbolSize: isSelected ? size + 5 : size,
        itemStyle: {
          color,
          borderColor: isSelected ? "#0f172a" : "#ffffff",
          borderWidth: isSelected ? 2.5 : 1.2,
          shadowBlur: isSelected ? 14 : 5,
          shadowColor: isSelected ? "rgba(15,23,42,0.45)" : "rgba(15,23,42,0.18)"
        },
        label: {
          show: state.showLabels && (isSelected || destinations.length <= 45 || d.train_count >= 12),
          formatter: "{b}",
          position: "right",
          distance: 5,
          fontSize: isSelected ? 12.5 : 10.5,
          fontWeight: isSelected ? 700 : 500,
          color: "#1e293b",
          backgroundColor: "rgba(255,255,255,0.78)",
          padding: [1, 4],
          borderRadius: 3
        }
      };
    });

    const originSeriesData = originValid
      ? [
          {
            name: origin.name,
            value: [origin.lng, origin.lat, 0]
          }
        ]
      : [];

    const trainRouteSeries =
      state.activeTrainRoute && state.activeTrainRoute.length >= 2
        ? [
            {
              name: "当前车次线路",
              type: "lines",
              coordinateSystem: "geo",
              polyline: true,
              zlevel: 4,
              data: [{ coords: state.activeTrainRoute }],
              lineStyle: {
                color: "#0f172a",
                width: 3,
                opacity: 0.85,
                type: "dashed"
              }
            }
          ]
        : [];

    const existingGeo = state.mapChart.getOption()?.geo?.[0];
    const geoConfig = {
      map: "china",
      roam: true,
      scaleLimit: { min: 1.0, max: 14 },
      itemStyle: {
        areaColor: "#f8fafc",
        borderColor: "#cbd5e1",
        borderWidth: 0.9
      },
      emphasis: {
        itemStyle: { areaColor: "#e2e8f0" },
        label: { show: false }
      },
      select: { disabled: true },
      regions: [
        {
          name: "南海诸岛",
          itemStyle: { areaColor: "#f8fafc", borderColor: "#cbd5e1" }
        }
      ]
    };

    if (recenter) {
      geoConfig.center = recenter.center;
      geoConfig.zoom = recenter.zoom;
    } else if (existingGeo?.center && existingGeo?.zoom) {
      geoConfig.center = existingGeo.center;
      geoConfig.zoom = existingGeo.zoom;
    } else {
      geoConfig.center = [104.5, 36.2];
      geoConfig.zoom = 1.22;
    }

    const option = {
      animationDuration: 350,
      tooltip: {
        trigger: "item",
        backgroundColor: "rgba(15, 23, 42, 0.93)",
        borderColor: "rgba(148, 163, 184, 0.25)",
        borderWidth: 1,
        textStyle: { color: "#f8fafc", fontSize: 12 },
        padding: [10, 12],
        formatter: (params) => {
          if (params.seriesName === "出发城市") {
            const stations = (origin.stations || []).map((s) => s.name).join("、");
            return `<div style="font-weight:700;font-size:13px;margin-bottom:4px">出发地：${escapeHtml(origin.name)}</div>
                    <div style="color:#cbd5e1;max-width:240px;white-space:normal">包含车站：${escapeHtml(stations || "-")}</div>`;
          }
          if (params.seriesName === "可达城市" && params.data?.dest) {
            const d = params.data.dest;
            const hsLine =
              d.hs_min_minutes != null
                ? `<div>高铁/动车：<b>${formatDuration(d.hs_min_minutes)}</b>（${d.hs_train_count} 趟）</div>`
                : "";
            const regLine =
              d.reg_min_minutes != null
                ? `<div>普速火车：<b>${formatDuration(d.reg_min_minutes)}</b>（${d.reg_train_count} 趟）</div>`
                : "";
            const ft = d.fastest_train;
            return `
              <div style="min-width:190px;line-height:1.6">
                <div style="font-weight:700;font-size:13.5px;margin-bottom:4px">
                  ${escapeHtml(origin.name)} → ${escapeHtml(d.city)}
                  ${d.province ? `<span style="font-weight:400;color:#94a3b8;font-size:11px"> · ${escapeHtml(d.province)}</span>` : ""}
                </div>
                <div>最短历时：<b style="color:#38bdf8">${formatDuration(d.min_minutes)}</b>（共 ${d.train_count} 趟）</div>
                ${hsLine}
                ${regLine}
                <div style="margin-top:4px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.14);color:#cbd5e1;font-size:11.5px">
                  最快车次：${escapeHtml(ft.train_code)} (${escapeHtml(ft.from_station)} ${escapeHtml(ft.depart_time)} → ${escapeHtml(ft.to_station)} ${escapeHtml(ft.arrive_time)})
                </div>
                <div style="color:#93c5fd;font-size:11px;margin-top:2px">点击查看全部车次与经停站</div>
              </div>
            `;
          }
          return "";
        }
      },
      geo: geoConfig,
      series: [
        {
          name: "直达连线",
          type: "lines",
          coordinateSystem: "geo",
          zlevel: 1,
          silent: true,
          data: linesData
        },
        {
          name: "可达城市",
          type: "scatter",
          coordinateSystem: "geo",
          zlevel: 2,
          data: scatterData
        },
        {
          name: "出发城市",
          type: "effectScatter",
          coordinateSystem: "geo",
          zlevel: 3,
          rippleEffect: { brushType: "stroke", scale: 3.6, period: 4 },
          symbolSize: 13,
          itemStyle: {
            color: "#ef4444",
            borderColor: "#ffffff",
            borderWidth: 2,
            shadowBlur: 10,
            shadowColor: "rgba(239, 68, 68, 0.5)"
          },
          label: {
            show: true,
            formatter: "{b}",
            position: "top",
            distance: 6,
            fontSize: 13,
            fontWeight: 700,
            color: "#ffffff",
            backgroundColor: "#dc2626",
            padding: [3, 7],
            borderRadius: 5
          },
          data: originSeriesData
        },
        ...trainRouteSeries
      ]
    };

    state.mapChart.setOption(option, true);
  }

  function selectDestination(destCity) {
    state.selectedDestCity = destCity;
    state.drawerDirection = "outbound";
    state.drawerBypassFilters = false;
    state.activeTrainRoute = null;
    state.drawerCategory = "all";
    state.drawerStationFilter = "";
    renderDestinationList();
    renderMap();
    loadTrainsForDestination(destCity);
  }

  function closeDrawer() {
    state.selectedDestCity = null;
    state.drawerDirection = "outbound";
    state.drawerBypassFilters = false;
    state.activeTrainRoute = null;
    el.detailDrawer.hidden = true;
    renderDestinationList();
    renderMap();
  }

  async function loadTrainsForDestination(destCity) {
    if (state.abortTrains) state.abortTrains.abort();
    const controller = new AbortController();
    state.abortTrains = controller;

    const isReturn = state.drawerDirection === "return";
    const fromCity = isReturn ? destCity : state.originCity;
    const toCity = isReturn ? state.originCity : destCity;

    el.detailDrawer.hidden = false;
    el.drawerFromCity.textContent = fromCity;
    el.drawerToCity.textContent = toCity;
    el.drawerDirectionBadge.textContent = isReturn ? "返程" : "去程";
    el.drawerDirectionBadge.classList.toggle("is-return", isReturn);
    el.btnToggleReturn.textContent = isReturn ? "⇄ 查看去程" : "⇄ 查看返程";
    el.btnToggleReturn.classList.toggle("active", isReturn);
    el.btnToggleReturn.title = isReturn
      ? `切回去程：${state.originCity} → ${destCity}`
      : `查看返程：${destCity} → ${state.originCity}`;
    el.btnSwitchOrigin.title = `将「${destCity}」设为新的出发城市`;

    el.drawerSummary.textContent = "加载车次中...";
    el.drawerTrainList.innerHTML = `<div class="empty-state">正在加载直达车次...</div>`;

    try {
      const query = state.drawerBypassFilters
        ? { from_city: fromCity, to_city: toCity }
        : applyActiveFilters({ from_city: fromCity, to_city: toCity }, true);
      const data = await fetchTrains(query, controller.signal);
      state.drawerTrains = data.trains || [];
      state.drawerCategory = "all";
      state.drawerStationFilter = "";

      // Populate station pair filter
      const pairSet = new Set();
      for (const t of state.drawerTrains) {
        pairSet.add(`${t.from_station} → ${t.to_station}`);
      }
      const pairs = [...pairSet].sort();
      el.drawerStationFilter.innerHTML =
        `<option value="">全部站对 (${pairs.length})</option>` +
        pairs.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join("");
      el.drawerStationFilter.value = "";

      // Reset pills
      el.drawerTypePills.querySelectorAll(".mini-pill").forEach((b) => {
        b.classList.toggle("active", b.dataset.cat === "all");
      });

      const hsCount = state.drawerTrains.filter((t) => t.category === "highspeed").length;
      const regCount = state.drawerTrains.length - hsCount;
      const minDur = state.drawerTrains.length
        ? Math.min(...state.drawerTrains.map((t) => t.duration_minutes))
        : null;
      const distStr = data.distance_km != null ? `直线约 ${Math.round(data.distance_km)} km · ` : "";
      const bypassTag = state.drawerBypassFilters ? " · 已放宽全部条件" : "";
      el.drawerSummary.textContent = `${distStr}共 ${state.drawerTrains.length} 趟（高铁动车 ${hsCount} / 普速 ${regCount}）${minDur != null ? ` · 最快 ${formatDuration(minDur)}` : ""}${bypassTag}`;

      if (state.drawerTrains.length === 0 && !state.drawerBypassFilters) {
        await renderEmptyDrawerWithFallback(fromCity, toCity, destCity, isReturn, controller.signal);
        return;
      }

      renderDrawerTrains();
    } catch (err) {
      if (err.name === "AbortError") return;
      el.drawerTrainList.innerHTML = `<div class="empty-state">加载失败：${escapeHtml(err.message)}</div>`;
    }
  }

  async function renderEmptyDrawerWithFallback(fromCity, toCity, destCity, isReturn, signal) {
    const hasFilter =
      state.maxMinutes > 0 || state.category !== "all" || Boolean(state.departWindow);
    if (!hasFilter) {
      el.drawerTrainList.innerHTML = `<div class="empty-state">${escapeHtml(fromCity)} 暂无直达 ${escapeHtml(toCity)} 的车次</div>`;
      return;
    }

    try {
      const allData = await fetchTrains({ from_city: fromCity, to_city: toCity }, signal);
      if (!allData.trains || allData.trains.length === 0) {
        el.drawerTrainList.innerHTML = `<div class="empty-state">${escapeHtml(fromCity)} 暂无直达 ${escapeHtml(toCity)} 的车次</div>`;
        return;
      }
      const minDur = Math.min(...allData.trains.map((t) => t.duration_minutes));
      const dirLabel = isReturn ? "返程" : "直达";
      el.drawerTrainList.innerHTML = `
        <div class="empty-state">
          <div>当前左侧筛选条件（时长 / 车型 / 时段）下暂无${dirLabel}车次。</div>
          <div style="margin-top:6px;font-size:12px;color:#475569">
            ${escapeHtml(fromCity)} → ${escapeHtml(toCity)} 全部条件下共有 <strong>${allData.count}</strong> 趟${dirLabel}车次（最快 <strong>${formatDuration(minDur)}</strong>）。
          </div>
          <div class="empty-actions">
            <button type="button" class="btn-primary-soft" id="btnShowUnfilteredDrawer">不限条件查看全部 ${allData.count} 趟</button>
          </div>
        </div>
      `;
      document.getElementById("btnShowUnfilteredDrawer")?.addEventListener("click", () => {
        state.drawerBypassFilters = true;
        loadTrainsForDestination(destCity);
      });
    } catch (err) {
      if (err.name === "AbortError") return;
      el.drawerTrainList.innerHTML = `<div class="empty-state">当前筛选条件下无直达车次</div>`;
    }
  }

  function renderDrawerTrains() {
    let list = [...state.drawerTrains];
    if (state.drawerCategory !== "all") {
      list = list.filter((t) => t.category === state.drawerCategory);
    }
    if (state.drawerStationFilter) {
      list = list.filter((t) => `${t.from_station} → ${t.to_station}` === state.drawerStationFilter);
    }
    list.sort((a, b) => {
      if (state.drawerSort === "depart") {
        return a.depart_minutes - b.depart_minutes || a.duration_minutes - b.duration_minutes;
      }
      if (state.drawerSort === "arrive") {
        return a.arrive_minutes - b.arrive_minutes || a.duration_minutes - b.duration_minutes;
      }
      return a.duration_minutes - b.duration_minutes || a.depart_minutes - b.depart_minutes;
    });

    if (list.length === 0) {
      el.drawerTrainList.innerHTML = `<div class="empty-state">当前筛选条件下无直达车次</div>`;
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const t of list) {
      const card = document.createElement("div");
      card.className = "train-card";
      const isHs = t.category === "highspeed";
      const dayTag = t.day_diff > 0 ? `<span class="day-plus">+${t.day_diff}天</span>` : "";
      const stopsText = t.stops_between > 0 ? `经停 ${t.stops_between} 站` : "直达无经停";

      card.innerHTML = `
        <div class="train-card-main">
          <div class="train-code-col">
            <span class="train-code">${escapeHtml(t.train_code)}</span>
            <span class="train-badge ${isHs ? "train-badge-hs" : "train-badge-reg"}">
              ${isHs ? "高铁/动车" : "普速火车"}
            </span>
          </div>
          <div class="train-times-col">
            <div class="station-time">
              <span class="time-big">${escapeHtml(t.depart_time)}</span>
              <span class="station-small">${escapeHtml(t.from_station)}</span>
            </div>
            <div class="journey-mid">
              <span class="journey-line"></span>
              <span class="stops-hint">${stopsText}</span>
            </div>
            <div class="station-time right">
              <span class="time-big">${escapeHtml(t.arrive_time)}${dayTag}</span>
              <span class="station-small">${escapeHtml(t.to_station)}</span>
            </div>
          </div>
          <div class="duration-col">
            <span class="duration-val">${formatDurationCompact(t.duration_minutes)}</span>
            <span class="expand-hint">经停时刻 ▾</span>
          </div>
        </div>
        <div class="stops-panel" hidden></div>
      `;

      const mainRow = card.querySelector(".train-card-main");
      const stopsPanel = card.querySelector(".stops-panel");
      const expandHint = card.querySelector(".expand-hint");

      mainRow.addEventListener("click", async () => {
        const isOpen = !stopsPanel.hidden;
        if (isOpen) {
          stopsPanel.hidden = true;
          expandHint.textContent = "经停时刻 ▾";
          state.activeTrainRoute = null;
          renderMap();
          return;
        }
        stopsPanel.hidden = false;
        expandHint.textContent = "收起时刻 ▴";
        if (!stopsPanel.dataset.loaded) {
          stopsPanel.innerHTML = `<div style="font-size:12px;color:#64748b">正在加载经停时刻表...</div>`;
          try {
            const detail = await fetchTrainStops(t.trip_id);
            const stops = detail.stops || [];
            stopsPanel.dataset.loaded = "1";
            stopsPanel.dataset.coords = JSON.stringify(
              stops.filter((s) => s.lng != null && s.lat != null).map((s) => [s.lng, s.lat])
            );
            stopsPanel.innerHTML = renderStopsTable(stops, t.from_seq, t.to_seq);
          } catch (err) {
            stopsPanel.innerHTML = `<div style="font-size:12px;color:#dc2626">加载失败：${escapeHtml(err.message)}</div>`;
          }
        }
        if (stopsPanel.dataset.coords) {
          try {
            state.activeTrainRoute = JSON.parse(stopsPanel.dataset.coords);
            renderMap();
          } catch (_) {}
        }
      });

      fragment.appendChild(card);
    }

    el.drawerTrainList.innerHTML = "";
    el.drawerTrainList.appendChild(fragment);
  }

  function renderStopsTable(stops, fromSeq, toSeq) {
    if (!stops.length) return `<div style="font-size:12px;color:#64748b">暂无经停数据</div>`;
    const rows = stops
      .map((s) => {
        let cls = "";
        if (s.seq === fromSeq || s.seq === toSeq) cls = "stop-endpoint";
        else if (s.seq > fromSeq && s.seq < toSeq) cls = "stop-segment";
        const stay = s.stay_minutes > 0 ? `${s.stay_minutes}分` : "-";
        const dayHint = s.day_diff > 0 ? ` (+${s.day_diff}天)` : "";
        return `
          <tr class="${cls}">
            <td>${s.seq}</td>
            <td>${escapeHtml(s.station_name)}${s.city_name && s.city_name !== s.station_name ? ` <span style="color:#64748b;font-size:11px">(${escapeHtml(s.city_name)})</span>` : ""}</td>
            <td>${escapeHtml(s.arrive_time)}${dayHint}</td>
            <td>${escapeHtml(s.depart_time)}</td>
            <td>${stay}</td>
          </tr>
        `;
      })
      .join("");
    return `
      <table class="stops-table">
        <thead>
          <tr><th>序</th><th>车站</th><th>到达</th><th>发车</th><th>停留</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  function normalizeSearch(raw) {
    const qRaw = (raw || "").trim().toLowerCase();
    const qCompact = qRaw.replace(/[\s'’]+/g, "");
    const qCity = qCompact.length >= 3 && qCompact.endsWith("市") ? qCompact.slice(0, -1) : qCompact;
    return { qRaw, qCompact, qCity };
  }

  function matchCities(rawQuery, limit = 35) {
    const { qRaw, qCompact, qCity } = normalizeSearch(rawQuery);
    if (!qCompact) return state.cities.slice(0, Math.min(30, limit));

    const searchWith = (termRaw, termCompact, termCity) => {
      const scored = [];
      for (const c of state.cities) {
        const nameL = c.name.toLowerCase();
        const pyL = (c.pinyin || "").toLowerCase();
        const iniL = (c.initials || "").toLowerCase();
        const provL = (c.province || "").toLowerCase();
        const stL = (c.station_names_search || "").toLowerCase();

        let rank = -1;
        if (nameL === termCity || nameL === termCompact) rank = 0;
        else if (nameL.startsWith(termCity) || pyL === termCompact || iniL === termCompact) rank = 1;
        else if (pyL.startsWith(termCompact) || iniL.startsWith(termCompact)) rank = 2;
        else if (nameL.includes(termCity) || pyL.includes(termCompact) || iniL.includes(termCompact)) rank = 3;
        else if (provL.includes(termCity) || stL.includes(termRaw) || stL.includes(termCity)) rank = 4;

        if (rank >= 0) {
          scored.push({ rank, city: c });
        }
      }
      scored.sort((a, b) => a.rank - b.rank || b.city.direct_cities - a.city.direct_cities);
      return scored.slice(0, limit).map((s) => s.city);
    };

    let matches = searchWith(qRaw, qCompact, qCity);
    if (
      matches.length === 0 &&
      state.originCity &&
      qCompact.startsWith(state.originCity.toLowerCase()) &&
      qCompact.length > state.originCity.length
    ) {
      const stripped = qCompact.slice(state.originCity.length);
      const strippedCity = stripped.length >= 3 && stripped.endsWith("市") ? stripped.slice(0, -1) : stripped;
      matches = searchWith(stripped, stripped, strippedCity);
    }
    return matches;
  }

  async function renderEmptyFilterState() {
    if (state.abortProbe) state.abortProbe.abort();
    const rawFilter = state.destFilter.trim();
    const { qCity } = normalizeSearch(rawFilter);
    const candidate =
      state.cityMap.get(rawFilter) ||
      state.cityMap.get(rawFilter.replace(/市$/, "")) ||
      matchCities(rawFilter, 5).find((c) => c.name.toLowerCase() === qCity || (c.pinyin || "").toLowerCase() === qCity) ||
      null;

    if (!candidate) {
      el.destinationList.innerHTML = `<div class="empty-state">当前可达列表中没有匹配 “${escapeHtml(rawFilter)}” 的城市或省份</div>`;
      return;
    }

    if (candidate.name === state.originCity) {
      el.destinationList.innerHTML = `<div class="empty-state">「${escapeHtml(candidate.name)}」当前就是出发城市。</div>`;
      return;
    }

    const durLabel = state.maxMinutes > 0 ? `${formatDuration(state.maxMinutes)}以内` : "当前条件";
    el.destinationList.innerHTML = `
      <div class="empty-state" id="emptyFilterHint">
        <div>当前筛选（${escapeHtml(state.originCity)}出发 · ${escapeHtml(durLabel)}）中暂未包含「<strong>${escapeHtml(candidate.name)}</strong>」。</div>
        <div id="probeRouteInfo" style="margin-top:6px;font-size:12px;color:#475569">正在查询直达车次耗时...</div>
        <div class="empty-actions">
          <button type="button" class="btn-primary-soft" id="btnSwitchToSearched">将「${escapeHtml(candidate.name)}」设为出发城市</button>
        </div>
      </div>
    `;

    document.getElementById("btnSwitchToSearched")?.addEventListener("click", () => {
      el.destFilterInput.value = "";
      state.destFilter = "";
      chooseOriginCity(candidate.name);
    });

    const controller = new AbortController();
    state.abortProbe = controller;
    try {
      const qFiltered = applyActiveFilters({ from_city: state.originCity, to_city: candidate.name }, false);
      let res = await fetchTrains(qFiltered, controller.signal);
      let matchedWithCurrentMode = true;
      if (res.count === 0 && (state.category !== "all" || state.departWindow)) {
        const allRes = await fetchTrains({ from_city: state.originCity, to_city: candidate.name }, controller.signal);
        if (allRes.count > 0) {
          res = allRes;
          matchedWithCurrentMode = false;
        }
      }

      const infoEl = document.getElementById("probeRouteInfo");
      const actionsEl = document.querySelector("#emptyFilterHint .empty-actions");
      if (!infoEl || !actionsEl) return;

      if (res.count === 0) {
        infoEl.textContent = `${state.originCity} 暂无直达 ${candidate.name} 的铁路车次。`;
        return;
      }
      const minDur = Math.min(...res.trains.map((t) => t.duration_minutes));

      if (!matchedWithCurrentMode) {
        infoEl.innerHTML = `${escapeHtml(state.originCity)} → ${escapeHtml(candidate.name)} 在全部车次下有 <strong>${res.count}</strong> 趟直达（最快 <strong>${formatDuration(minDur)}</strong>），但在当前车次类型或出发时段下无匹配车次。`;
        const resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.className = "btn-secondary btn-sm";
        resetBtn.textContent = "重置筛选并查看";
        resetBtn.addEventListener("click", () => {
          state.category = "all";
          el.categoryControl.querySelectorAll(".seg-btn").forEach((b) => {
            b.classList.toggle("active", b.dataset.category === "all");
          });
          syncTypeCheckboxesFromCategory("all");
          state.departWindow = "";
          el.departWindowSelect.value = "";
          if (state.maxMinutes > 0 && minDur > state.maxMinutes) {
            state.maxMinutes = [60, 120, 180, 300, 480, 720, 1440].find((m) => m >= minDur) || 0;
            updateDurationUI();
          }
          loadReachable({ autoCloseDrawer: false }).then(() => {
            selectDestination(candidate.name);
          });
        });
        actionsEl.prepend(resetBtn);
        return;
      }

      infoEl.innerHTML = `${escapeHtml(state.originCity)} → ${escapeHtml(candidate.name)} 共有 <strong>${res.count}</strong> 趟直达车次，最快需 <strong>${formatDuration(minDur)}</strong>。`;

      if (state.maxMinutes > 0 && minDur > state.maxMinutes) {
        const nextPreset = [60, 120, 180, 300, 480, 720, 1440].find((m) => m >= minDur) || 0;
        const label = nextPreset > 0 ? `放宽至 ${formatDuration(nextPreset)}以内查看` : "不限时长查看";
        const expandBtn = document.createElement("button");
        expandBtn.type = "button";
        expandBtn.className = "btn-secondary btn-sm";
        expandBtn.textContent = label;
        expandBtn.addEventListener("click", () => {
          state.maxMinutes = nextPreset;
          updateDurationUI();
          loadReachable({ autoCloseDrawer: false }).then(() => {
            selectDestination(candidate.name);
          });
        });
        actionsEl.prepend(expandBtn);
      }
    } catch (_) {}
  }

  // City Combobox Search
  function renderCityDropdown(query) {
    const matches = matchCities(query, 35);
    state.dropdownItems = matches;
    state.dropdownIndex = matches.length > 0 ? 0 : -1;

    if (matches.length === 0) {
      el.cityDropdown.innerHTML = `<div class="dropdown-item" style="color:#64748b;cursor:default">未找到匹配城市或车站</div>`;
      el.cityDropdown.hidden = false;
      return;
    }

    el.cityDropdown.innerHTML = matches
      .map(
        (c, idx) => `
        <div class="dropdown-item${idx === 0 ? " active" : ""}" data-city="${escapeHtml(c.name)}">
          <div>
            <span class="dropdown-city">${escapeHtml(c.name)}</span>
            ${c.province ? `<span class="dropdown-sub">${escapeHtml(c.province)}</span>` : ""}
          </div>
          <span class="dropdown-meta">${c.station_count}站 · 直达${c.direct_cities}城</span>
        </div>
      `
      )
      .join("");
    el.cityDropdown.hidden = false;
  }

  function chooseOriginCity(cityName) {
    if (!state.cityMap.has(cityName)) return;
    state.originCity = cityName;
    el.citySearchInput.value = cityName;
    el.clearCityBtn.hidden = false;
    el.cityDropdown.hidden = true;
    loadReachable({ autoCloseDrawer: true });
  }

  function bindEvents() {
    el.citySearchInput.addEventListener("focus", () => {
      state.justFocusedOrigin = true;
      el.citySearchInput.select();
      renderCityDropdown(el.citySearchInput.value === state.originCity ? "" : el.citySearchInput.value);
    });

    el.citySearchInput.addEventListener("mouseup", (e) => {
      if (state.justFocusedOrigin) {
        e.preventDefault();
        el.citySearchInput.select();
        state.justFocusedOrigin = false;
      }
    });

    el.citySearchInput.addEventListener("compositionstart", () => {
      state.isComposingOrigin = true;
    });

    el.citySearchInput.addEventListener("compositionend", () => {
      state.isComposingOrigin = false;
      el.clearCityBtn.hidden = !el.citySearchInput.value;
      renderCityDropdown(el.citySearchInput.value);
    });

    el.citySearchInput.addEventListener("input", () => {
      state.justFocusedOrigin = false;
      el.clearCityBtn.hidden = !el.citySearchInput.value;
      renderCityDropdown(el.citySearchInput.value);
    });

    el.citySearchInput.addEventListener("keydown", (e) => {
      if (e.isComposing || state.isComposingOrigin || e.keyCode === 229) return;
      if (el.cityDropdown.hidden) {
        if (e.key === "ArrowDown" || e.key === "Enter") {
          renderCityDropdown(el.citySearchInput.value === state.originCity ? "" : el.citySearchInput.value);
        }
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        state.dropdownIndex = Math.min(state.dropdownItems.length - 1, state.dropdownIndex + 1);
        highlightDropdown();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        state.dropdownIndex = Math.max(0, state.dropdownIndex - 1);
        highlightDropdown();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const picked = state.dropdownItems[state.dropdownIndex] || state.dropdownItems[0];
        if (picked) chooseOriginCity(picked.name);
      } else if (e.key === "Escape") {
        el.cityDropdown.hidden = true;
      }
    });

    el.clearCityBtn.addEventListener("click", () => {
      state.justFocusedOrigin = false;
      el.citySearchInput.value = "";
      el.clearCityBtn.hidden = true;
      el.citySearchInput.focus();
      renderCityDropdown("");
    });

    el.cityDropdown.addEventListener("mousedown", (e) => {
      const item = e.target.closest(".dropdown-item[data-city]");
      if (item) {
        e.preventDefault();
        chooseOriginCity(item.dataset.city);
      }
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".city-combobox")) {
        el.cityDropdown.hidden = true;
        const typed = el.citySearchInput.value.trim();
        const exactCity =
          state.cityMap.get(typed) ||
          (typed.endsWith("市") && typed.length >= 3 ? state.cityMap.get(typed.slice(0, -1)) : null);
        if (exactCity && exactCity.name !== state.originCity) {
          chooseOriginCity(exactCity.name);
          return;
        }
        if (state.originCity && el.citySearchInput.value !== state.originCity) {
          el.citySearchInput.value = state.originCity;
          el.clearCityBtn.hidden = false;
        }
      }
    });

    el.hotCities.addEventListener("click", (e) => {
      const btn = e.target.closest(".hot-city-btn[data-city]");
      if (btn) chooseOriginCity(btn.dataset.city);
    });

    const debouncedLoad = debounce(() => loadReachable({ autoCloseDrawer: false }), 120);

    el.durationSlider.addEventListener("input", () => {
      state.maxMinutes = Number(el.durationSlider.value);
      updateDurationUI();
      debouncedLoad();
    });

    el.durationPresets.addEventListener("click", (e) => {
      const btn = e.target.closest(".chip[data-minutes]");
      if (!btn) return;
      state.maxMinutes = Number(btn.dataset.minutes);
      updateDurationUI();
      loadReachable({ autoCloseDrawer: false });
    });

    el.categoryControl.addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn[data-category]");
      if (!btn) return;
      state.category = btn.dataset.category;
      el.categoryControl.querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      syncTypeCheckboxesFromCategory(state.category);
      loadReachable({ autoCloseDrawer: false });
    });

    el.toggleAdvancedBtn.addEventListener("click", () => {
      const willShow = el.advancedFilters.hidden;
      el.advancedFilters.hidden = !willShow;
      el.toggleAdvancedBtn.textContent = willShow ? "收起筛选 ▴" : "精细筛选 ▾";
    });

    el.typeCheckboxes.addEventListener("change", () => {
      state.selectedTypes.clear();
      el.typeCheckboxes.querySelectorAll("input[type='checkbox']:checked").forEach((cb) => {
        state.selectedTypes.add(cb.value);
      });
      if (state.selectedTypes.size === 0) {
        // Prevent empty selection; revert all checked
        syncTypeCheckboxesFromCategory("all");
        state.category = "all";
      }
      syncCategoryButtonsFromTypes();
      loadReachable({ autoCloseDrawer: false });
    });

    el.departWindowSelect.addEventListener("change", () => {
      state.departWindow = el.departWindowSelect.value;
      loadReachable({ autoCloseDrawer: false });
    });

    el.destFilterInput.addEventListener("input", () => {
      state.destFilter = el.destFilterInput.value;
      renderDestinationList();
    });

    el.sortSelect.addEventListener("change", () => {
      state.sortBy = el.sortSelect.value;
      renderDestinationList();
    });

    el.btnFocusReachable.addEventListener("click", () => {
      renderMap({ recenter: computeGeoView(true) });
    });

    el.btnResetChina.addEventListener("click", () => {
      renderMap({ recenter: computeGeoView(false) });
    });

    el.btnToggleLines.addEventListener("click", () => {
      state.showLines = !state.showLines;
      el.btnToggleLines.classList.toggle("active", state.showLines);
      renderMap();
    });

    el.btnToggleLabels.addEventListener("click", () => {
      state.showLabels = !state.showLabels;
      el.btnToggleLabels.classList.toggle("active", state.showLabels);
      renderMap();
    });

    el.btnCloseDrawer.addEventListener("click", closeDrawer);

    el.btnToggleReturn.addEventListener("click", () => {
      if (!state.selectedDestCity) return;
      state.drawerDirection = state.drawerDirection === "return" ? "outbound" : "return";
      state.drawerBypassFilters = false;
      state.activeTrainRoute = null;
      renderMap();
      loadTrainsForDestination(state.selectedDestCity);
    });

    el.btnSwitchOrigin.addEventListener("click", () => {
      if (state.selectedDestCity) {
        chooseOriginCity(state.selectedDestCity);
      }
    });

    el.drawerStationFilter.addEventListener("change", () => {
      state.drawerStationFilter = el.drawerStationFilter.value;
      renderDrawerTrains();
    });

    el.drawerSortSelect.addEventListener("change", () => {
      state.drawerSort = el.drawerSortSelect.value;
      renderDrawerTrains();
    });

    el.drawerTypePills.addEventListener("click", (e) => {
      const btn = e.target.closest(".mini-pill[data-cat]");
      if (!btn) return;
      state.drawerCategory = btn.dataset.cat;
      el.drawerTypePills.querySelectorAll(".mini-pill").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      renderDrawerTrains();
    });
  }

  function highlightDropdown() {
    const items = el.cityDropdown.querySelectorAll(".dropdown-item");
    items.forEach((node, idx) => {
      node.classList.toggle("active", idx === state.dropdownIndex);
      if (idx === state.dropdownIndex) {
        node.scrollIntoView({ block: "nearest" });
      }
    });
  }

  async function detectDataSource() {
    try {
      const resp = await fetch("./api/meta");
      const ct = (resp.headers.get("content-type") || "").toLowerCase();
      if (resp.ok && ct.includes("application/json")) {
        const meta = await resp.json();
        if (meta && meta.city_count != null) {
          state.mode = "api";
          return meta;
        }
      }
    } catch (_) {}

    state.mode = "static";
    const meta = await apiGet("./static-data/meta.json", undefined, { cache: "no-cache" });
    state.stopShards = meta.stop_shards || 32;
    state.dataVersion = meta.built_at || meta.gtfs_tag || "";
    return meta;
  }

  async function bootstrap() {
    bindEvents();
    updateDurationUI();

    const mapReady = initMap();

    try {
      const meta = await detectDataSource();
      const citiesResp = await apiGet(
        state.mode === "api" ? "./api/cities" : staticUrl("./static-data/cities.json")
      );

      const tagDate = meta.gtfs_tag ? meta.gtfs_tag.replace(/^gtfs-/, "").slice(0, 8) : "";
      const datePretty = tagDate.length === 8
        ? `${tagDate.slice(0, 4)}-${tagDate.slice(4, 6)}-${tagDate.slice(6, 8)}`
        : meta.built_at?.slice(0, 10) || "本地";
      el.metaText.textContent = `数据 ${datePretty} · ${meta.city_count} 城 · ${meta.train_count} 车次`;
      el.metaBadge.title = `模式：${state.mode === "api" ? "本地服务端" : "纯静态托管"}\n数据源：${meta.source || "chinese-railway-gtfs"} (${meta.gtfs_tag || ""})\n车站：${meta.station_count} 座，直达城对：${meta.city_pair_count} 组`;

      state.cities = citiesResp.cities || [];
      state.citiesByIndex = state.cities;
      state.cityMap = new Map(state.cities.map((c) => [c.name, c]));

      if (!state.cityMap.has(state.originCity) && state.cities.length > 0) {
        state.originCity = state.cities[0].name;
      }

      renderHotCities();
      const reachableReady = loadReachable({ autoCloseDrawer: true });
      await Promise.all([mapReady, reachableReady]);
      renderMap();
    } catch (err) {
      el.metaText.textContent = "数据加载失败";
      el.destinationList.innerHTML = `<div class="empty-state">无法连接后端服务或数据库尚未构建：${escapeHtml(err.message)}</div>`;
    }
  }

  bootstrap();
})();
