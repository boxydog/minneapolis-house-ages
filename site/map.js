{
  // Distances on the map are in feet, from the northwest corner. Zoom is screen pixels per foot.
  const HOUSE_FEET = 34;
  const STREET_FEET = 32;
  const MAX_ZOOM = 2;
  const BLOCK_ZOOM = 0.78;
  const NEIGHBORHOOD_NAMES_ZOOM = 0.025;
  const STREET_NAMES_ZOOM = 0.18;
  const OLDEST_ZOOM = 0.3;
  const YEAR_LABELS_ZOOM = 0.75;

  // The animation runs at a steady number of houses a second, so that busy years take
  // longer than quiet ones. The first few houses each get a moment of their own.
  const HOUSES_PER_SECOND = 3500;
  const SECONDS_PER_YEAR = 0.06;
  const FIRST_HOUSE_SECONDS = 2;
  const EARLY_HOUSE_SECONDS = 0.5;
  const EARLY_HOUSES = 30;
  const SECONDS_NEW = 0.35;

  // Darker is older. Each color is for the start of its era, and shades year by year
  // toward the next one, so that two houses of the same decade can still be told apart.
  // The colors change fastest through the 1920s, since most houses were built by then.
  const ERAS = [
    // Solid black, so that the few buildings this old stand out.
    { label: 'Before 1900', last: 1899, color: '#000000', endColor: '#000000' },
    { label: 'Listed as 1900', last: 1900, color: '#35209c' },
    { label: '1901 to 1909', last: 1909, color: '#5420a0' },
    { label: '1910s', last: 1919, color: '#85209a' },
    { label: '1920s', last: 1929, color: '#c02a6e' },
    { label: '1930s', last: 1939, color: '#e04f3d' },
    { label: '1940s', last: 1949, color: '#ea6f2a' },
    { label: '1950s', last: 1959, color: '#f08a1e' },
    { label: '1960s', last: 1969, color: '#f39d1c' },
    { label: '1970s', last: 1979, color: '#f3a51f' },
    { label: '1980s', last: 1989, color: '#f3ad22' },
    { label: '1990s', last: 1999, color: '#f3b526' },
    { label: '2000s', last: 2009, color: '#f3bf2b' },
    { label: '2010s', last: 2019, color: '#f2cb33' },
    { label: '2020s', last: Infinity, color: '#f0d73c' },
  ];
  const NEWEST_COLOR = '#eedf45';
  // Periods with fewer buildings than this get bigger dots when picked, so that they can be found.
  const FEW_BUILDINGS = 3000;
  const FIRST_DARK_TEXT_YEAR = 1940;
  const OLDEST_COLOR = '#00a99a';
  const FADED = '#d3d7d8';
  const LAND = '#f4f5f3', WATER = '#bfdbea', PARK = '#dbe9d0', INK = '#22262a';

  const byId = id => document.getElementById(id);
  // A house below is any building with homes in it, unless it says otherwise.
  const { firstYear, counts, numbers, streets, street, neighborhoods, neighborhood } = BUILDINGS;
  const { isApartment, units, otherAddresses } = BUILDINGS;
  const xy = Float32Array.from(BUILDINGS.xy);
  // Apartment buildings are drawn larger the more homes they have.
  const feetAcross = Float32Array.from(units, (count, house) =>
    isApartment[house] ? Math.min(140, HOUSE_FEET + 10 * Math.sqrt(count)) : HOUSE_FEET);
  const houseCount = numbers.length;
  const lastYear = firstYear + counts.length - 1;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // before[n] is how many houses were built before year firstYear + n.
  const before = [0];
  counts.forEach((count, idx) => before.push(before[idx] + count));
  const yearOf = new Uint16Array(houseCount);
  counts.forEach((count, idx) => yearOf.fill(firstYear + idx, before[idx], before[idx + 1]));
  const eraOfYear = year => ERAS.findIndex(era => year <= era.last);
  const eraOf = Uint8Array.from(yearOf, eraOfYear);
  // apartmentsBefore[n] is how many of the oldest n buildings are apartments.
  const apartmentsBefore = new Uint32Array(houseCount + 1);
  isApartment.forEach((is, house) => { apartmentsBefore[house + 1] = apartmentsBefore[house] + is; });
  // Where each era starts and ends in the list of houses, which runs from oldest to newest.
  let eraStart = 0;
  ERAS.forEach(era => {
    const past = before[Math.min(counts.length, Math.max(0, era.last - firstYear + 1))];
    era.from = eraStart;
    era.to = eraStart = past;
  });
  const address = house => `${numbers[house]} ${streets[street[house]]}`;

  // A block is one street's houses with the same hundred, on both sides, from oldest to newest.
  const blockOf = house => `${Math.floor(parseInt(numbers[house], 10) / 100)} ${street[house]}`;
  const blocks = new Map();
  for (let house = 0; house < houseCount; house++) {
    const block = blockOf(house);
    if (blocks.has(block)) blocks.get(block).push(house);
    else blocks.set(block, [house]);
  }
  // Includes ties, and skips blocks of one house.
  const oldestOnBlock = [...blocks.values()].filter(block => block.length > 1)
    .flatMap(block => block.filter(house => yearOf[house] === yearOf[block[0]]));

  const places = neighborhoods.map(name => ({ name, count: 0, west: 1e9, east: 0, north: 1e9, south: 0 }));
  const city = { west: 1e9, east: 0, north: 1e9, south: 0 };
  for (let house = 0; house < houseCount; house++) {
    const x = xy[house * 2], y = xy[house * 2 + 1];
    places[neighborhood[house]].count++;
    for (const box of [places[neighborhood[house]], city]) {
      box.west = Math.min(box.west, x); box.east = Math.max(box.east, x);
      box.north = Math.min(box.north, y); box.south = Math.max(box.south, y);
    }
  }

  const map = byId('map'), tip = byId('tip'), scrub = byId('scrub');
  const ctx = map.getContext('2d');
  const baseCanvas = document.createElement('canvas');
  const houseCanvas = document.createElement('canvas');
  let ratio = 1, width = 0, height = 0, pixels, image;
  let view = { x: 0, y: 0, zoom: 0.01 }, cityZoom = 0.01, baseDrawnFor = '';
  // The current time, in years. Its fraction is how much of that year has been built.
  let now = lastYear + 1, playing = false, lastFrame = 0;
  // -1 shows everything. onlyKind is otherwise 0 for houses or 1 for apartments.
  let onlyEra = -1, onlyKind = -1, marked = -1, drawPending = false, flight = 0;

  // ---- Time ----

  const housesAt = time => {
    const idx = Math.min(counts.length - 1, Math.floor(time - firstYear));
    return before[idx] + Math.ceil(counts[idx] * Math.min(1, time - firstYear - idx));
  };
  const secondsIn = idx => {
    let seconds = SECONDS_PER_YEAR + counts[idx] / HOUSES_PER_SECOND;
    if (idx === 0) seconds = FIRST_HOUSE_SECONDS;
    else if (counts[idx] && before[idx + 1] < EARLY_HOUSES) seconds = EARLY_HOUSE_SECONDS;
    return seconds;
  };
  const moveTime = (time, seconds) => {
    const direction = Math.sign(seconds);
    let left = Math.abs(seconds);
    while (left > 0 && (direction > 0 ? time < lastYear + 1 : time > firstYear)) {
      const idx = direction > 0 ? Math.floor(time - firstYear) : Math.ceil(time - firstYear) - 1;
      const edge = firstYear + idx + (direction > 0 ? 1 : 0);
      const toEdge = Math.abs(edge - time) * secondsIn(idx);
      if (toEdge <= left) time = edge;
      else time += direction * left / secondsIn(idx);
      left -= toEdge;
    }
    return time;
  };

  // ---- Drawing ----

  const screenX = x => (x - view.x) * view.zoom + width / 2;
  const screenY = y => (y - view.y) * view.zoom + height / 2;

  const outline = shapes => {
    const path = new Path2D();
    for (const points of shapes) {
      path.moveTo(points[0], points[1]);
      for (let idx = 2; idx < points.length; idx += 2) path.lineTo(points[idx], points[idx + 1]);
    }
    return path;
  };
  const water = outline(BASEMAP.water), parks = outline(BASEMAP.parks);
  const majorStreets = outline(BASEMAP.streets.filter(each => each.major).flatMap(each => each.paths));
  const minorStreets = outline(BASEMAP.streets.filter(each => !each.major).flatMap(each => each.paths));

  const drawBase = () => {
    const key = [view.x, view.y, view.zoom, map.width, map.height].join();
    if (key === baseDrawnFor) return;
    baseDrawnFor = key;
    const base = baseCanvas.getContext('2d');
    base.setTransform(1, 0, 0, 1, 0, 0);
    base.fillStyle = LAND;
    base.fillRect(0, 0, map.width, map.height);
    const scale = view.zoom * ratio;
    base.setTransform(scale, 0, 0, scale, map.width / 2 - view.x * scale, map.height / 2 - view.y * scale);
    base.fillStyle = PARK;
    base.fill(parks, 'evenodd');
    base.fillStyle = WATER;
    base.fill(water, 'evenodd');
    // Streets are gray lines from afar and white pavement close up.
    const close = view.zoom > 0.06;
    base.lineCap = 'round';
    base.strokeStyle = close ? '#dfe2e1' : '#e3e6e5';
    if (view.zoom > 0.03) {
      base.lineWidth = Math.max(STREET_FEET * 0.8, 0.8 / view.zoom);
      base.stroke(minorStreets);
    }
    base.strokeStyle = close ? '#cfd4d4' : '#d8dcdb';
    base.lineWidth = Math.max(STREET_FEET, 0.9 / view.zoom);
    base.stroke(majorStreets);
  };

  const channels = hex => [1, 3, 5].map(start => parseInt(hex.slice(start, start + 2), 16));
  const packed = ([red, green, blue]) => (0xff << 24 | blue << 16 | green << 8 | red) >>> 0;
  const eraEndColor = idx => ERAS[idx].endColor ?? ERAS[idx + 1]?.color ?? NEWEST_COLOR;
  const yearPixels = counts.map((_, idx) => {
    const year = firstYear + idx, era = eraOfYear(year);
    const start = era ? ERAS[era - 1].last + 1 : firstYear;
    const part = (year - start) / (Math.min(lastYear, ERAS[era].last) + 1 - start);
    const to = channels(eraEndColor(era));
    return packed(channels(ERAS[era].color).map((from, channel) => Math.round(from + (to[channel] - from) * part)));
  });
  const housePixel = house => yearPixels[yearOf[house] - firstYear];
  const fadedPixel = packed(channels(FADED)), whitePixel = packed([255, 255, 255]);
  const isShown = house => onlyKind < 0 || isApartment[house] === onlyKind;

  // Houses go straight into pixels, since drawing this many shapes would stutter.
  const drawHouses = (total, fresh) => {
    pixels.fill(0);
    const scale = view.zoom * ratio, columns = map.width, rows = map.height;
    const left = columns / 2 - view.x * scale, top = rows / 2 - view.y * scale;
    // A lone house would vanish on a map of the whole city, so dots start big and shrink as it fills.
    const smallest = (1.8 + 6 /(1 + total / 250)) * ratio;
    const usual = Uint16Array.from({ length: 141 }, (_, feet) =>
      Math.max(1, Math.round(Math.max(feet * scale, smallest * Math.sqrt(feet / HOUSE_FEET)))));
    const place = (house, pixel, size) => {
      const x = Math.round(xy[house * 2] * scale + left - size / 2);
      const y = Math.round(xy[house * 2 + 1] * scale + top - size / 2);
      const side = Math.max(1, Math.round(size));
      const right = Math.min(columns, x + side), bottom = Math.min(rows, y + side);
      const from = Math.max(0, x);
      if (from < right) {
        for (let row = Math.max(0, y); row < bottom; row++) {
          const end = row * columns + right;
          for (let spot = row * columns + from; spot < end; spot++) pixels[spot] = pixel;
        }
      }
    };
    for (let house = 0; house < total; house++) {
      if (isShown(house)) {
        const size = usual[Math.round(feetAcross[house])];
        if (onlyEra >= 0) place(house, fadedPixel, size);
        else place(house, housePixel(house), house >= fresh ? Math.max(size * 1.3, 2.6 * ratio) : size);
      }
    }
    // The chosen era, or else the oldest one, goes on top and is big enough to spot.
    const { from: topFrom, to: topTo } = ERAS[Math.max(0, onlyEra)];
    const spotted = (topTo - topFrom < FEW_BUILDINGS ? 4 : 2.6) * ratio;
    for (let house = topFrom; house < Math.min(total, topTo); house++) {
      const isSmall = usual[Math.round(feetAcross[house])] < spotted;
      if (onlyEra <= 0 && isSmall && isShown(house)) place(house, whitePixel, spotted + 2 * ratio);
    }
    for (let house = topFrom; house < Math.min(total, topTo); house++) {
      if (isShown(house)) place(house, housePixel(house), Math.max(spotted, usual[Math.round(feetAcross[house])]));
    }
    houseCanvas.getContext('2d').putImageData(image, 0, 0);
  };

  const label = (text, x, y, angle, size) => {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.font = `600 ${size}px "Avenir Next", Avenir, "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#ffffffe6';
    ctx.strokeText(text, 0, 0);
    ctx.fillStyle = INK;
    ctx.fillText(text, 0, 0);
    ctx.restore();
  };

  // Each street is named once, on the stretch nearest the middle of the screen.
  const drawStreetNames = () => {
    for (const { name, paths } of BASEMAP.streets) {
      let best = null, nearest = Infinity;
      for (const points of paths) {
        const x = screenX((points[0] + points[points.length - 2]) / 2);
        const y = screenY((points[1] + points[points.length - 1]) / 2);
        const distance = Math.hypot(x - width / 2, y - height / 2);
        if (distance < nearest && x > 50 && x < width - 50 && y > 30 && y < height - 30) {
          nearest = distance;
          best = { points, x, y };
        }
      }
      if (best && name) {
        const { points, x, y } = best;
        let angle = Math.atan2(points[points.length - 1] - points[1], points[points.length - 2] - points[0]);
        if (angle > Math.PI / 2 - 0.01) angle -= Math.PI;
        if (angle < -Math.PI / 2 - 0.01) angle += Math.PI;
        label(name, x, y, angle, 12);
      }
    }
  };

  const drawNeighborhoodNames = () => {
    for (const place of places) {
      const needed = place.name.length * 7;
      if ((place.east - place.west) * view.zoom > needed) {
        label(place.name, screenX((place.west + place.east) / 2), screenY((place.north + place.south) / 2), 0, 13);
      }
    }
  };

  const outlineOldest = total => {
    ctx.strokeStyle = OLDEST_COLOR;
    ctx.lineWidth = 3;
    for (const house of oldestOnBlock) {
      const side = feetAcross[house] * view.zoom + 3;
      const x = screenX(xy[house * 2]), y = screenY(xy[house * 2 + 1]);
      if (house < total && isShown(house) && x > -side && x < width + side && y > -side && y < height + side) {
        ctx.strokeRect(x - side / 2, y - side / 2, side, side);
      }
    }
  };

  const drawYears = total => {
    ctx.font = '600 11px "Avenir Next", Avenir, "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let house = 0; house < total; house++) {
      const x = screenX(xy[house * 2]), y = screenY(xy[house * 2 + 1]);
      if (isShown(house) && x > -20 && x < width + 20 && y > -20 && y < height + 20) {
        const isPlain = onlyEra >= 0 && eraOf[house] !== onlyEra;
        ctx.fillStyle = isPlain || yearOf[house] >= FIRST_DARK_TEXT_YEAR ?'#111' : '#fff';
        ctx.fillText(yearOf[house], x, y);
      }
    }
  };

  const countShown = (from, to) => {
    const apartments = apartmentsBefore[to] - apartmentsBefore[from];
    return [to - from, to - from - apartments, apartments][onlyKind + 1];
  };

  const drawPanel = total => {
    const year = Math.min(lastYear, Math.floor(now)), idx = year - firstYear;
    byId('year').textContent = year;
    const shown = countShown(0, total);
    const noun = ['building', 'house', 'apartment building'][onlyKind + 1];
    byId('count').textContent = `${shown.toLocaleString()} ${noun}${shown === 1 ? '' : 's'}`;
    byId('newest').textContent = before[idx + 1] < EARLY_HOUSES
      ? `${total === 1 ? 'Oldest' : 'Newest'}:${address(total - 1)}, ${yearOf[total - 1]}` : '';
    byId('play').textContent = playing ? 'Pause' : now > lastYear ? 'Play' :'Resume';
    scrub.value = now;
    scrub.setAttribute('aria-valuetext', `${year}, ${total} buildings`);
    byId('everything').hidden = onlyEra < 0;
    [...byId('kinds').children].forEach((button, idx) => button.setAttribute('aria-pressed', idx - 1 === onlyKind));
    const largest = Math.max(...ERAS.map(era => countShown(era.from, era.to)));
    ERAS.forEach((era, eraIdx) => {
      const built = countShown(era.from, Math.max(era.from, Math.min(total, era.to)));
      era.bar.style.width = `${built / largest * 100}%`;
      era.number.textContent = built.toLocaleString();
      era.button.setAttribute('aria-pressed', eraIdx === onlyEra);
    });
  };

  const draw = () => {
    drawPending = false;
    const total = housesAt(now);
    drawBase();
    drawHouses(total, playing ? housesAt(moveTime(now, -SECONDS_NEW)) : total);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(baseCanvas, 0, 0);
    ctx.drawImage(houseCanvas, 0, 0);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    if (view.zoom >= OLDEST_ZOOM) outlineOldest(total);
    if (view.zoom >= YEAR_LABELS_ZOOM) drawYears(total);
    if (view.zoom >= STREET_NAMES_ZOOM) drawStreetNames();
    else if (view.zoom >= NEIGHBORHOOD_NAMES_ZOOM) drawNeighborhoodNames();
    if (marked >= 0) {
      ctx.strokeStyle = INK;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(screenX(xy[marked * 2]), screenY(xy[marked * 2 + 1]), Math.max(9, feetAcross[marked] * view.zoom * 0.85), 0, 7);
      ctx.stroke();
    }
    drawPanel(total);
  };
  const redraw = () => {
    if (!drawPending) requestAnimationFrame(draw);
    drawPending = true;
  };

  // ---- Moving around ----

  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const setView = (x, y, zoom) => {
    view = {
      x: clamp(x, city.west, city.east),
      y: clamp(y, city.north, city.south),
      zoom: clamp(zoom, cityZoom, MAX_ZOOM),
    };
    tip.hidden = true;
    redraw();
  };
  // Keeps the spot under (atX, atY) in place.
  const zoomBy = (factor, atX, atY) => {
    const zoom = clamp(view.zoom * factor, cityZoom, MAX_ZOOM);
    const shift = 1 / view.zoom - 1 / zoom;
    setView(view.x + (atX - width / 2) * shift, view.y + (atY - height / 2) * shift, zoom);
  };
  const fitting = box => {
    const margin = 300;
    return {
      x: (box.west + box.east) / 2,
      y: (box.north + box.south) / 2,
      zoom: Math.min(width / (box.east - box.west + 2 * margin), height / (box.south - box.north + 2 * margin)),
    };
  };
  const flyTo = target => {
    const start = view, began = performance.now(), thisFlight = ++flight;
    const step = time => {
      if (thisFlight !== flight) return;
      const part = still ? 1 : clamp((time - began) / 900, 0, 1);
      const eased = part * part * (3 - 2 * part);
      const zoom = start.zoom * (target.zoom / start.zoom) ** eased;
      // Moves the center in step with the zoom, so that the target stays in sight.
      const span = 1 / start.zoom - 1 / target.zoom;
      const along = Math.abs(span) < 1e-6 ? eased : (1 / start.zoom - 1 / zoom) / span;
      setView(start.x + (target.x - start.x) * along, start.y + (target.y - start.y) * along, zoom);
      if (part < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  const ordinal = number => {
    const ending = { one: 'st', two: 'nd', few: 'rd', other: 'th' };
    return number + ending[new Intl.PluralRules('en', { type: 'ordinal' }).select(number)];
  };
  const rankOnBlock = house => {
    const block = blocks.get(blockOf(house));
    const older = block.filter(other => yearOf[other] < yearOf[house]).length;
    const isTied = block.filter(other => yearOf[other] === yearOf[house]).length > 1;
    let rank = `${isTied ? 'Tied for ' : ''}${older ? ordinal(older + 1) : 'oldest'} of ${block.length} on block`;
    if (block.length === 1) rank = 'Only house on block';
    return rank[0].toUpperCase() + rank.slice(1);
  };

  const showTip = (atX, atY) => {
    const total = housesAt(now);
    let best = -1, nearest = 18;
    for (let house = 0; house < total; house++) {
      const distance = Math.hypot(screenX(xy[house * 2]) - atX, screenY(xy[house * 2 + 1]) - atY)
        * HOUSE_FEET / feetAcross[house];
      if (distance < nearest && isShown(house)) { nearest = distance; best = house; }
    }
    tip.hidden = best < 0;
    if (best >= 0) {
      const built = yearOf[best] === 1900 ? 'listed as 1900' : `built ${yearOf[best]}`;
      const homes = isApartment[best] && units[best] > 1 ? `, ${units[best]}-unit building` : '';
      tip.textContent = `${address(best)}, ${built}${homes}\n${rankOnBlock(best)}`;
      const half = tip.offsetWidth / 2 + 6;
      tip.style.left = `${clamp(screenX(xy[best * 2]), half, Math.max(half, width - half))}px`;
      tip.style.top = `${Math.max(75, screenY(xy[best * 2 + 1]))}px`;
    }
  };

  const fingers = new Map();
  map.addEventListener('pointerdown', event => {
    flight++;
    map.setPointerCapture(event.pointerId);
    fingers.set(event.pointerId, { x: event.offsetX, y: event.offsetY });
    showTip(event.offsetX, event.offsetY);
  });
  map.addEventListener('pointermove', event => {
    const old = fingers.get(event.pointerId), x = event.offsetX, y = event.offsetY;
    if (!old) {
      showTip(x, y);
    } else if (old.x !== x || old.y !== y) {
      const other = [...fingers].find(([id]) => id !== event.pointerId)?.[1];
      fingers.set(event.pointerId, { x, y });
      if (other) {
        const spread = Math.hypot(x - other.x, y - other.y) / Math.max(1, Math.hypot(old.x - other.x, old.y - other.y));
        zoomBy(spread, (x + other.x) / 2, (y + other.y) / 2);
        setView(view.x - (x - old.x) / 2 / view.zoom, view.y - (y - old.y) / 2 / view.zoom, view.zoom);
      } else {
        setView(view.x - (x - old.x) / view.zoom, view.y - (y - old.y) / view.zoom, view.zoom);
      }
    }
  });
  for (const type of ['pointerup', 'pointercancel']) {
    map.addEventListener(type, event => fingers.delete(event.pointerId));
  }
  map.addEventListener('pointerleave', () => { tip.hidden = true; });
  map.addEventListener('wheel', event => {
    event.preventDefault();
    flight++;
    const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
    zoomBy(Math.exp(-clamp(event.deltaY * lines, -120, 120) * (event.ctrlKey ? 0.01 : 0.003)), event.offsetX, event.offsetY);
  }, { passive: false });
  map.addEventListener('dblclick', event => zoomBy(2, event.offsetX, event.offsetY));
  byId('closer').addEventListener('click', () => flyTo({ ...view, zoom: Math.min(MAX_ZOOM, view.zoom * 2) }));
  byId('farther').addEventListener('click', () => flyTo({ ...view, zoom: Math.max(cityZoom, view.zoom / 2) }));

  // ---- Finding a place ----

  const picker = byId('neighborhood');
  places.map((place, idx) => ({ ...place, idx }))
    .filter(place => place.name)
    .sort((one, two) => one.name.localeCompare(two.name))
    .forEach(place => picker.add(new Option(place.name, place.idx)));
  picker.addEventListener('change', () => {
    marked = -1;
    flyTo(fitting(picker.value === '' ? city : places[picker.value]));
  });

  const search = byId('address'), list = byId('matches');
  let matches = [], chosen = 0;
  const findHouses = text => {
    const words = text.toLowerCase().split(/[\s,.]+/).filter(Boolean);
    const [number, ...rest] = words;
    const wanted = streets.map(name => {
      const parts = name.toLowerCase().split(' ');
      return rest.every(word => parts.some(part => part.startsWith(word)));
    });
    // Holds the address as text, and the building there.
    const found = new Map();
    const check = (itsNumber, itsStreet, house) => {
      // A finished number must match whole, so that 35 Garfield does not find 3515.
      const same = rest.length ? itsNumber === number : itsNumber.startsWith(number);
      if (same && wanted[itsStreet]) found.set(`${itsNumber} ${streets[itsStreet]}`, house);
    };
    for (let house = 0; house < houseCount; house++) check(numbers[house], street[house], house);
    for (const other of otherAddresses) check(...other);
    return [...found].map(([text, house]) => ({ text, house }))
      .sort((one, two) => one.text.localeCompare(two.text, 'en', { numeric: true })).slice(0, 8);
  };
  const showMatches = () => {
    list.replaceChildren(...matches.map((match, idx) => {
      const item = document.createElement('li');
      item.role = 'option';
      item.textContent = match.text;
      item.setAttribute('aria-selected', idx === chosen);
      item.addEventListener('pointerdown', event => { event.preventDefault(); goTo(match); });
      return item;
    }));
    if (!matches.length && search.value.trim()) {
      const item = document.createElement('li');
      item.textContent = 'No home found';
      list.append(item);
    }
    list.hidden = !list.children.length;
    search.setAttribute('aria-expanded', !list.hidden);
  };
  const goTo = ({ text, house }) => {
    marked = house;
    if (!isShown(house)) onlyKind = -1;
    playing = false;
    now = Math.max(now, yearOf[house] + 1);
    search.value = text;
    list.hidden = true;
    search.setAttribute('aria-expanded', false);
    picker.value = neighborhood[house];
    flyTo({ x: xy[house * 2], y: xy[house * 2 + 1], zoom: BLOCK_ZOOM });
  };
  search.addEventListener('input', () => {
    matches = search.value.trim() ? findHouses(search.value) : [];
    chosen = 0;
    showMatches();
  });
  search.addEventListener('keydown', event => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step && matches.length) {
      event.preventDefault();
      chosen = (chosen + step + matches.length) % matches.length;
      showMatches();
    } else if (event.key === 'Enter' && matches.length) {
      goTo(matches[chosen]);
    } else if (event.key === 'Escape') {
      list.hidden = true;
    }
  });
  search.addEventListener('blur', () => { list.hidden = true; });

  // ---- Panel ----

  ERAS.forEach((era, idx) => {
    era.button = document.createElement('button');
    era.button.type = 'button';
    const swatch = document.createElement('i'), name = document.createElement('span');
    const track = document.createElement('span');
    era.bar = document.createElement('b');
    era.number = document.createElement('em');
    era.bar.style.background = era.color;
    swatch.style.background = `linear-gradient(90deg, ${era.color}, ${eraEndColor(idx)})`;
    name.textContent = era.label;
    track.append(era.bar);
    era.button.append(swatch, name, track, era.number);
    era.button.addEventListener('click', () => { onlyEra = onlyEra === idx ? -1 : idx; redraw(); });
    byId('eras').append(era.button);
  });
  byId('everything').addEventListener('click', () => { onlyEra = -1; redraw(); });
  [...byId('kinds').children].forEach((button, idx) => {
    button.addEventListener('click', () => { onlyKind = idx - 1; redraw(); });
  });

  const tick = time => {
    if (!playing) return;
    // A tab left in the background resumes where it was.
    now = moveTime(now, Math.min(0.1, (time - lastFrame) / 1000));
    lastFrame = time;
    playing = now < lastYear + 1;
    draw();
    requestAnimationFrame(tick);
  };
  byId('play').addEventListener('click', () => {
    playing = !playing;
    if (playing) {
      if (now > lastYear) now = firstYear + 0.001;
      lastFrame = performance.now();
      requestAnimationFrame(tick);
    }
    redraw();
  });
  scrub.min = firstYear + 0.001;
  scrub.max = lastYear + 1;
  scrub.addEventListener('input', () => { playing = false; now = Number(scrub.value); redraw(); });

  const resize = () => {
    const wasWholeCity = view.zoom <= cityZoom;
    ratio = devicePixelRatio || 1;
    width = map.clientWidth;
    height = map.clientHeight;
    for (const canvas of [map, baseCanvas, houseCanvas]) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    image = houseCanvas.getContext('2d').createImageData(map.width, map.height);
    pixels = new Uint32Array(image.data.buffer);
    const whole = fitting(city);
    cityZoom = whole.zoom;
    if (wasWholeCity) setView(whole.x, whole.y, whole.zoom);
    baseDrawnFor = '';
    draw();
  };
  new ResizeObserver(resize).observe(map);
}
