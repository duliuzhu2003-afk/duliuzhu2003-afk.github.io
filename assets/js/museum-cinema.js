/* Museum shot: one real 3D mesh, hidden-line rendering and text measurement only. */
(function () {
  'use strict';

  var story = document.querySelector('[data-museum-story]');
  var cinema = document.querySelector('[data-museum-cinema]');
  if (!story || !cinema) return;

  var copy = story.querySelector('[data-cinema-copy]');
  var titleBlock = copy && copy.querySelector('h3');
  var descriptionBlock = copy && copy.querySelector('.cinema-description');
  var ctaBlock = copy && copy.querySelector('.cinema-cta');
  var compactTextBlocks = [];
  var flight = cinema.querySelector('[data-cinema-flight]');
  var image = cinema.querySelector('[data-cinema-image]');
  var canvas = cinema.querySelector('[data-cinema-canvas]');
  var data = window.MUSEUM_CINEMA_MODEL;
  var lineRecords = [];
  var prepared = false;
  var ready = false;
  var failed = false;
  var lastAngle = -999;
  var lastDraw = -1;
  var gl = null;
  var program = null;
  var positionLocation = -1;
  var matrixLocation = null;
  var colorLocation = null;
  var meshBuffer = null;
  var lineBuffer = null;
  var silhouetteBuffer = null;
  var meshIndexBuffer = null;
  var positions = null;
  var projected = null;
  var faceSigns = null;
  var edges = [];
  var lineGroups = [];
  var triangleCount = 0;
  var currentViewHash = '0';
  var currentSilhouetteSegments = 0;
  var pixelRatio = 1;

  function clamp(value) {
    return Math.max(0, Math.min(1, value));
  }

  function smoothstep(value) {
    var t = clamp(value);
    return t * t * (3 - 2 * t);
  }

  function easeInOutCubic(value) {
    var t = clamp(value);
    return t < 0.5 ? 4 * t * t * t : 1 - 4 * Math.pow(1 - t, 3);
  }

  function mix(a, b, amount) {
    return a + (b - a) * amount;
  }

  function number(value) {
    return Math.abs(value) < 0.000001 ? 0 : Number(value.toFixed(4));
  }

  function validModel(value) {
    return Boolean(value && value.format === 'museum-mesh-v1' &&
      value.encoding === 'base64-little-endian-int16-points-uint16-indices' &&
      value.width === 1600 && value.height === 848 && value.pointScale > 0 &&
      Number.isInteger(value.vertexCount) && value.vertexCount > 2500 &&
      Number.isInteger(value.opaqueTriangleCount) && value.opaqueTriangleCount > 6000 &&
      typeof value.positions === 'string' && typeof value.triangles === 'string' &&
      typeof value.glassTriangles === 'string' && Array.isArray(value.lines) &&
      Array.isArray(value.lineKinds) && Array.isArray(value.components) &&
      value.components.includes('main-shell') && value.components.includes('curved-tail-shell') &&
      value.components.includes('glazed-entrance') && value.camera &&
      value.camera.projection === 'orthographic' && Number.isFinite(value.camera.azimuth) &&
      Number.isFinite(value.camera.elevation) && Number.isFinite(value.camera.scale) &&
      Array.isArray(value.camera.target) && value.camera.target.length === 3 &&
      Array.isArray(value.camera.offset) && value.camera.offset.length === 2);
  }

  function bytesFromBase64(value) {
    var binary = window.atob(value);
    var bytes = new Uint8Array(binary.length);
    for (var index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  function decodePoints(value, count) {
    var bytes = bytesFromBase64(value);
    if (bytes.byteLength !== count * 6) throw new Error('Museum point buffer has an unexpected length.');
    var view = new DataView(bytes.buffer);
    var output = new Float32Array(count * 3);
    for (var index = 0; index < output.length; index += 1) {
      output[index] = view.getInt16(index * 2, true) * data.pointScale;
    }
    return output;
  }

  function decodeIndices(value, count) {
    var bytes = bytesFromBase64(value);
    if (bytes.byteLength !== count * 2) throw new Error('Museum index buffer has an unexpected length.');
    var view = new DataView(bytes.buffer);
    var output = new Uint16Array(count);
    for (var index = 0; index < count; index += 1) output[index] = view.getUint16(index * 2, true);
    return output;
  }

  function cross(a, b) {
    return [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0]
    ];
  }

  function normalize(value) {
    var length = Math.hypot(value[0], value[1], value[2]) || 1;
    return [value[0] / length, value[1] / length, value[2] / length];
  }

  function dot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  }

  function cameraMatrix(angle) {
    var camera = data.camera;
    var azimuth = (camera.azimuth + angle) * Math.PI / 180;
    var elevation = camera.elevation * Math.PI / 180;
    var direction = [
      Math.cos(elevation) * Math.cos(azimuth),
      Math.cos(elevation) * Math.sin(azimuth),
      Math.sin(elevation)
    ];
    var right = [-Math.sin(azimuth), Math.cos(azimuth), 0];
    var up = normalize(cross(direction, right));
    var sx = camera.scale * 2 / data.width;
    var sy = camera.scale * 2 / data.height;
    var target = camera.target;
    return {
      direction: direction,
      matrix: new Float32Array([
        right[0] * sx, up[0] * sy, -direction[0] / 400, 0,
        right[1] * sx, up[1] * sy, -direction[1] / 400, 0,
        right[2] * sx, up[2] * sy, -direction[2] / 400, 0,
        -dot(target, right) * sx + camera.offset[0] * 2 / data.width,
        -dot(target, up) * sy - camera.offset[1] * 2 / data.height,
        dot(target, direction) / 400, 1
      ])
    };
  }

  function compileShader(type, source) {
    var shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      var message = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(message || 'Museum shader compilation failed.');
    }
    return shader;
  }

  function buildEdges(indices) {
    var map = new Map();
    for (var index = 0; index < indices.length; index += 3) {
      var face = index / 3;
      var triangle = [indices[index], indices[index + 1], indices[index + 2]];
      for (var corner = 0; corner < 3; corner += 1) {
        var a = triangle[corner];
        var b = triangle[(corner + 1) % 3];
        var key = a < b ? a + ':' + b : b + ':' + a;
        var edge = map.get(key);
        if (edge) edge[3] = face;
        else map.set(key, [Math.min(a, b), Math.max(a, b), face, -1]);
      }
    }
    edges = Array.from(map.values());
    faceSigns = new Int8Array(indices.length / 3);
  }

  function addLineSegment(vertices, a, b) {
    vertices.push(a[0], a[1], a[2], b[0], b[1], b[2]);
  }

  function buildLines() {
    var vertices = [];
    lineGroups = [];
    data.lines.forEach(function (batch) {
      var kindIndex = batch[0];
      var counts = batch[2];
      var pointCount = counts.reduce(function (sum, count) { return sum + count; }, 0);
      var points = decodePoints(batch[3], pointCount);
      var cursor = 0;
      var start = vertices.length / 3;
      counts.forEach(function (count) {
        for (var index = 0; index < count - 1; index += 1) {
          var a = cursor + index;
          var b = a + 1;
          addLineSegment(vertices,
            [points[a * 3], points[a * 3 + 1], points[a * 3 + 2]],
            [points[b * 3], points[b * 3 + 1], points[b * 3 + 2]]);
        }
        cursor += count;
      });
      lineGroups.push({ kind: data.lineKinds[kindIndex], start: start, count: vertices.length / 3 - start });
    });
    gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
  }

  function initGL() {
    if (program) return;
    if (!gl) throw new Error('WebGL2 is unavailable for the museum mesh.');
    var vertex = compileShader(gl.VERTEX_SHADER, '#version 300 es\nprecision highp float;\nin vec3 aPosition;\nuniform mat4 uMatrix;\nvoid main(){gl_Position=uMatrix*vec4(aPosition,1.0);}');
    var fragment = compileShader(gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float;\nuniform vec4 uColor;\nout vec4 outColor;\nvoid main(){outColor=uColor;}');
    program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.bindAttribLocation(program, 0, 'aPosition');
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'Museum shader link failed.');
    gl.useProgram(program);
    positionLocation = gl.getAttribLocation(program, 'aPosition');
    matrixLocation = gl.getUniformLocation(program, 'uMatrix');
    colorLocation = gl.getUniformLocation(program, 'uColor');
    meshBuffer = gl.createBuffer();
    lineBuffer = gl.createBuffer();
    silhouetteBuffer = gl.createBuffer();
    meshIndexBuffer = gl.createBuffer();

    positions = decodePoints(data.positions, data.vertexCount);
    projected = new Float32Array(data.vertexCount * 3);
    var indices = decodeIndices(data.triangles, data.opaqueTriangleCount * 3);
    for (var check = 0; check < indices.length; check += 1) {
      if (indices[check] >= data.vertexCount) throw new Error('Museum triangle index is out of range.');
    }
    triangleCount = data.opaqueTriangleCount;
    gl.bindBuffer(gl.ARRAY_BUFFER, meshBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, meshIndexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    buildEdges(indices);
    buildLines();
    gl.enableVertexAttribArray(positionLocation);
  }

  function prepare(onSettled) {
    if (ready || failed || !image.dataset.cinemaSrc) return;
    if (prepared) return;
    prepared = true;
    try {
      initGL();
    } catch (error) {
      failed = true;
      if (onSettled) onSettled();
      return;
    }
    var loader = new Image();
    loader.decoding = 'async';
    loader.onload = function () {
      var decoded = loader.decode ? loader.decode() : Promise.resolve();
      decoded.then(function () {
        image.removeAttribute('srcset');
        image.removeAttribute('sizes');
        image.src = image.dataset.cinemaSrc;
        var displayed = image.decode ? image.decode() : Promise.resolve();
        displayed.then(function () {
          ready = true;
          if (onSettled) onSettled();
        }, function () {
          failed = true;
          if (onSettled) onSettled();
        });
      }, function () {
        failed = true;
        if (onSettled) onSettled();
      });
    };
    loader.onerror = function () {
      failed = true;
      if (onSettled) onSettled();
    };
    loader.src = image.dataset.cinemaSrc;
  }

  function measure() {
    lineRecords = [];
    compactTextBlocks = [];
    if (!copy) return;
    var previousDisplay = copy.style.display;
    copy.style.display = 'block';
    [titleBlock, descriptionBlock, ctaBlock].forEach(function (block) {
      if (block) block.style.transform = 'none';
    });
    var lines = copy.querySelectorAll('[data-cinema-line]');
    Array.prototype.forEach.call(lines, function (line) {
      var left = line.querySelector('.cinema-half--left');
      var right = line.querySelector('.cinema-half--right');
      if (!left || !right) return;
      left.style.transform = 'none';
      right.style.transform = 'none';
    });
    Array.prototype.forEach.call(lines, function (line) {
      var left = line.querySelector('.cinema-half--left');
      var right = line.querySelector('.cinema-half--right');
      if (!left || !right) return;
      var lineRect = line.getBoundingClientRect();
      var leftRect = left.getBoundingClientRect();
      var rightRect = right.getBoundingClientRect();
      if (lineRect.width <= 0 || lineRect.height <= 0) return;
      lineRecords.push({
        left: left, right: right, whole: line.hasAttribute('data-cinema-whole'),
        title: Boolean(line.closest('h3')),
        description: Boolean(line.closest('.cinema-description')),
        cta: Boolean(line.closest('.cinema-cta')),
        top: lineRect.top, bottom: lineRect.bottom,
        leftLeft: leftRect.left, leftRight: leftRect.right,
        rightLeft: rightRect.left, rightRight: rightRect.right
      });
    });
    [titleBlock, descriptionBlock, ctaBlock].forEach(function (block) {
      if (!block) return;
      var rect = block.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) compactTextBlocks.push({
        element: block, top: rect.top, bottom: rect.bottom,
        minimumTop: block === titleBlock ? 44 : 56
      });
    });
    if (previousDisplay) copy.style.display = previousDisplay;
    else copy.style.removeProperty('display');
    lastAngle = -999;
    lastDraw = -1;
  }

  function hashNumber(hash, value) {
    var integer = Math.round(value * 100) | 0;
    hash ^= integer & 65535;
    hash = Math.imul(hash, 16777619);
    hash ^= (integer >>> 16) & 65535;
    return Math.imul(hash, 16777619);
  }

  function projectVertices(matrix) {
    var hash = 2166136261;
    for (var index = 0; index < data.vertexCount; index += 1) {
      var offset = index * 3;
      var x = positions[offset], y = positions[offset + 1], z = positions[offset + 2];
      var px = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
      var py = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
      var pz = matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14];
      projected[offset] = px;
      projected[offset + 1] = py;
      projected[offset + 2] = pz;
      hash = hashNumber(hash, px);
      hash = hashNumber(hash, py);
      hash = hashNumber(hash, pz);
    }
    currentViewHash = (hash >>> 0).toString(16);
  }

  function buildSilhouette() {
    var triangleTotal = triangleCount;
    for (var face = 0; face < triangleTotal; face += 1) {
      var offset = face * 9;
      var ax = projected[offset], ay = projected[offset + 1];
      var bx = projected[offset + 3], by = projected[offset + 4];
      var cx = projected[offset + 6], cy = projected[offset + 7];
      var area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      faceSigns[face] = area > 0.00002 ? 1 : (area < -0.00002 ? -1 : 0);
    }
    var vertices = [];
    edges.forEach(function (edge) {
      var first = faceSigns[edge[2]];
      var second = edge[3] < 0 ? 0 : faceSigns[edge[3]];
      if (edge[3] >= 0 && (first === second || first === 0 || second === 0)) return;
      var a = edge[0] * 3, b = edge[1] * 3;
      var dx = projected[a] - projected[b], dy = projected[a + 1] - projected[b + 1];
      if (dx * dx + dy * dy < 0.0000004) return;
      addLineSegment(vertices,
        [positions[a], positions[a + 1], positions[a + 2]],
        [positions[b], positions[b + 1], positions[b + 2]]);
    });
    currentSilhouetteSegments = vertices.length / 6;
    gl.bindBuffer(gl.ARRAY_BUFFER, silhouetteBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW);
  }

  function bindPositions(buffer) {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(positionLocation);
    gl.vertexAttribPointer(positionLocation, 3, gl.FLOAT, false, 0, 0);
  }

  function lineColor(kind) {
    if (kind === 'outline') return [0.25, 0.23, 0.22, 0.96];
    if (kind === 'mullion' || kind === 'transom' || kind === 'support' || kind === 'bridge') return [0.31, 0.29, 0.28, 0.88];
    if (kind === 'rib') return [0.40, 0.38, 0.36, 0.78];
    return [0.47, 0.44, 0.42, 0.60];
  }

  function resizeCanvas() {
    var rect = canvas.getBoundingClientRect();
    var width = Math.max(1, Math.round(rect.width * pixelRatio));
    var height = Math.max(1, Math.round(rect.height * pixelRatio));
    var changed = canvas.width !== width || canvas.height !== height;
    if (changed) {
      canvas.width = width;
      canvas.height = height;
    }
    return changed;
  }

  function drawModel(angle, draw) {
    if (!program || gl.isContextLost()) {
      failed = true;
      return;
    }
    var resized = resizeCanvas();
    if (!resized && Math.abs(angle - lastAngle) < 0.00001 && Math.abs(draw - lastDraw) < 0.00001) return;
    var camera = cameraMatrix(angle);
    projectVertices(camera.matrix);
    buildSilhouette();

    var width = canvas.width, height = canvas.height;
    var viewportWidth = width;
    var viewportHeight = viewportWidth * data.height / data.width;
    if (viewportHeight > height) {
      viewportHeight = height;
      viewportWidth = viewportHeight * data.width / data.height;
    }
    var viewportX = (width - viewportWidth) * 0.5;
    var viewportY = (height - viewportHeight) * 0.5;
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.viewport(viewportX, viewportY, viewportWidth, viewportHeight);
    gl.useProgram(program);
    gl.uniformMatrix4fv(matrixLocation, false, camera.matrix);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.colorMask(false, false, false, false);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.2, 1.5);
    bindPositions(meshBuffer);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, meshIndexBuffer);
    gl.drawElements(gl.TRIANGLES, triangleCount * 3, gl.UNSIGNED_SHORT, 0);
    gl.disable(gl.POLYGON_OFFSET_FILL);

    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform4fv(colorLocation, [0.25, 0.23, 0.22, clamp(draw * 1.25)]);
    bindPositions(silhouetteBuffer);
    gl.drawArrays(gl.LINES, 0, currentSilhouetteSegments * 2);
    lineGroups.forEach(function (group, index) {
      var stagger = index / Math.max(1, lineGroups.length - 1) * 0.20;
      var localDraw = clamp(draw * 1.20 - stagger);
      var visibleVertices = Math.floor(group.count * localDraw / 2) * 2;
      if (!visibleVertices) return;
      gl.uniform4fv(colorLocation, lineColor(group.kind));
      bindPositions(lineBuffer);
      gl.drawArrays(gl.LINES, group.start, visibleVertices);
    });
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    canvas.dataset.cinemaAngle = number(angle) + 'deg';
    canvas.dataset.cinemaViewHash = currentViewHash;
    canvas.dataset.cinemaSilhouettes = String(currentSilhouetteSegments);
    canvas.dataset.cinemaVertices = String(data.vertexCount);
    canvas.dataset.cinemaTriangles = String(triangleCount);
    canvas.dataset.cinemaModel = data.format;
    lastAngle = angle;
    lastDraw = draw;
  }

  function avoidText(box, width, compact) {
    var gap = Math.max(18, width * 0.012);
    var edge = 20;
    if (compact) {
      compactTextBlocks.forEach(function (record) {
        var intersects = record.bottom > box.top && record.top < box.bottom;
        var shift = intersects ? Math.min(0, box.top - gap - record.bottom) : 0;
        shift = Math.max(shift, record.minimumTop - record.top);
        record.element.style.transform = Math.abs(shift) < 0.000001 ? 'none' : 'translate3d(0,' + number(shift) + 'px,0)';
      });
    }
    lineRecords.forEach(function (record) {
      if (compact && (record.title || record.description || record.cta)) {
        record.left.style.transform = 'none';
        record.right.style.transform = 'none';
        return;
      }
      var intersects = record.bottom > box.top && record.top < box.bottom;
      if (!intersects) {
        record.left.style.transform = 'none';
        record.right.style.transform = 'none';
        return;
      }
      if (record.whole) {
        var wholeCenter = (record.leftLeft + record.rightRight) * 0.5;
        var boxCenter = (box.left + box.right) * 0.5;
        var wholeShift = wholeCenter < boxCenter ? Math.min(0, box.left - gap - record.rightRight) : Math.max(0, box.right + gap - record.leftLeft);
        wholeShift = Math.max(wholeShift, edge - record.leftLeft);
        wholeShift = Math.min(wholeShift, width - edge - record.rightRight);
        var wholeTransform = Math.abs(wholeShift) < 0.000001 ? 'none' : 'translate3d(' + number(wholeShift) + 'px,0,0)';
        record.left.style.transform = wholeTransform;
        record.right.style.transform = wholeTransform;
        return;
      }
      var leftShift = Math.min(0, box.left - gap - record.leftRight);
      var rightShift = Math.max(0, box.right + gap - record.rightLeft);
      leftShift = Math.max(leftShift, edge - record.leftLeft);
      rightShift = Math.min(rightShift, width - edge - record.rightRight);
      record.left.style.transform = Math.abs(leftShift) < 0.000001 ? 'none' : 'translate3d(' + number(leftShift) + 'px,0,0)';
      record.right.style.transform = Math.abs(rightShift) < 0.000001 ? 'none' : 'translate3d(' + number(rightShift) + 'px,0,0)';
    });
  }

  function render(progress, width, height, compact) {
    if (!flight || !image || !canvas) return;
    var p = clamp(progress);
    var fly = easeInOutCubic(p / 0.20);
    var handoff = smoothstep((p - 0.82) / 0.18);
    var handoffFade = smoothstep((p - 0.90) / 0.10);
    var initialWidth = compact ? Math.min(width * 0.58, height * 0.40) : width * 0.30;
    var landedWidth = compact ? Math.min(width * 0.78, height * 0.62) : width * 0.54;
    var targetWidth = width * (compact ? 0.78 : 0.47917);
    var targetHeight = height * (compact ? 0.42 : 0.48);
    var flightWidth = mix(initialWidth, landedWidth, fly);
    var flightHeight = flightWidth * (848 / 1600);
    var centerX = width * 0.5;
    var centerY = mix(height * (compact ? 0.68 : 0.82), height * 0.50, fly);
    flightWidth = mix(flightWidth, targetWidth, handoff);
    flightHeight = mix(flightHeight, targetHeight, handoff);
    centerY = mix(centerY, height * 0.511, handoff);
    var left = centerX - flightWidth / 2;
    var top = centerY - flightHeight / 2;
    flight.style.width = number(flightWidth) + 'px';
    flight.style.height = number(flightHeight) + 'px';
    flight.style.transform = 'translate3d(' + number(left) + 'px,' + number(top) + 'px,0)';

    var draw = smoothstep((p - 0.20) / 0.09);
    var drawingOpacity = failed ? 0 : smoothstep((p - 0.20) / 0.045) * (1 - handoffFade);
    var photoOpacity = failed ? (1 - handoffFade) : (1 - smoothstep((p - 0.20) / 0.07)) * (1 - handoffFade);
    image.style.opacity = String(number(photoOpacity));
    canvas.style.opacity = String(number(drawingOpacity));
    if (!failed && p >= 0.20 && p <= 1 && ready) {
      var turn = clamp((p - 0.29) / 0.46);
      var angle = 52 * Math.sin(Math.PI * turn);
      if (turn === 0 || turn === 1 || Math.abs(angle) < 0.05) angle = 0;
      drawModel(angle, draw);
    }
    avoidText({ left: left, right: left + flightWidth, top: top, bottom: top + flightHeight }, width, compact);
    if (copy) {
      var copyOpacity = 1 - smoothstep((p - 0.22) / 0.12);
      copy.style.opacity = String(number(copyOpacity));
      copy.style.visibility = copyOpacity <= 0.001 ? 'hidden' : 'visible';
      copy.style.pointerEvents = copyOpacity > 0.2 ? 'auto' : 'none';
    }
    story.setAttribute('data-cinema-progress', p.toFixed(5));
    story.setAttribute('data-cinema-flight-box', [left, top, flightWidth, flightHeight].map(number).join(','));
    cinema.setAttribute('data-cinema-asset', failed ? 'fallback' : (ready && program ? 'model' : 'loading'));
  }

  function snapshot(includePixels) {
    var result = {
      format: data.format,
      angle: canvas.dataset.cinemaAngle || '0deg',
      viewHash: canvas.dataset.cinemaViewHash || '0',
      vertices: data.vertexCount,
      triangles: triangleCount,
      components: data.components.slice(),
      silhouetteSegments: currentSilhouetteSegments,
      glError: gl ? gl.getError() : -1,
      contextLost: gl ? gl.isContextLost() : true
    };
    if (includePixels && gl && !gl.isContextLost()) {
      var pixels = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      var hash = 2166136261;
      var visible = 0;
      for (var index = 0; index < pixels.length; index += 4) {
        if (pixels[index + 3] > 8) visible += 1;
        hash ^= pixels[index]; hash = Math.imul(hash, 16777619);
        hash ^= pixels[index + 1]; hash = Math.imul(hash, 16777619);
        hash ^= pixels[index + 2]; hash = Math.imul(hash, 16777619);
        hash ^= pixels[index + 3]; hash = Math.imul(hash, 16777619);
      }
      result.pixelHash = (hash >>> 0).toString(16);
      result.visiblePixels = visible;
      result.canvas = [canvas.width, canvas.height];
    }
    return result;
  }

  function reset() {
    lineRecords.forEach(function (record) {
      record.left.style.removeProperty('transform');
      record.right.style.removeProperty('transform');
    });
    lineRecords = [];
    compactTextBlocks.forEach(function (record) {
      record.element.style.removeProperty('transform');
    });
    compactTextBlocks = [];
    if (copy) {
      copy.style.removeProperty('opacity');
      copy.style.removeProperty('visibility');
      copy.style.removeProperty('pointer-events');
    }
    if (flight) {
      flight.style.removeProperty('width');
      flight.style.removeProperty('height');
      flight.style.removeProperty('transform');
    }
    if (image) image.style.removeProperty('opacity');
    if (canvas) {
      canvas.style.removeProperty('opacity');
      if (gl && !gl.isContextLost()) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      }
    }
    story.removeAttribute('data-cinema-progress');
    story.removeAttribute('data-cinema-flight-box');
    lastAngle = -999;
    lastDraw = -1;
  }

  if (canvas && validModel(data)) {
    try {
      gl = canvas.getContext('webgl2', {
        alpha: true, antialias: true, depth: true, stencil: false,
        preserveDrawingBuffer: true, premultipliedAlpha: false,
        powerPreference: 'high-performance'
      });
      pixelRatio = Math.min(1.5, window.devicePixelRatio || 1);
    } catch (error) {
      gl = null;
    }
  }

  window.MuseumCinema = {
    available: Boolean(flight && image && canvas && gl && validModel(data)),
    prepare: prepare,
    measure: measure,
    render: render,
    reset: reset,
    snapshot: snapshot
  };
}());
