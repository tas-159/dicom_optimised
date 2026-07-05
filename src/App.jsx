import "./App.css";
import { useCallback, useState, useEffect, useRef } from "react";
import { useDropzone } from "react-dropzone";
import dicomParser from "dicom-parser";

function App() {
  const [studyInfo, setStudyInfo] = useState(null);

  // frames : [{ rows, cols, storedValues, bitsAllocated, rescaleSlope, rescaleIntercept, windowCenter, windowWidth }]
  const [frames, setFrames] = useState([]);
  const [currentFrameIndex, setCurrentFrameIndex] = useState(0);

  const [windowCenter, setWindowCenter] = useState(40);
  const [windowWidth, setWindowWidth] = useState(80);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef(null);

  const canvasRef = useRef(null);

  const currentFrame = frames[currentFrameIndex] || null;

  // ===== Rendu image : SV -> PV (slope/intercept) -> WW/WL =====
  useEffect(() => {
    if (!currentFrame || !canvasRef.current) return;

    const {
      rows,
      cols,
      storedValues,
      rescaleSlope,
      rescaleIntercept,
    } = currentFrame;

    const canvas = canvasRef.current;

    const viewportWidth = canvas.parentElement.clientWidth;
    const viewportHeight = canvas.parentElement.clientHeight || 480;
    canvas.width = viewportWidth;
    canvas.height = viewportHeight;

    const ctx = canvas.getContext("2d");

    const imgCanvas = document.createElement("canvas");
    imgCanvas.width = cols;
    imgCanvas.height = rows;
    const imgCtx = imgCanvas.getContext("2d");
    const imgData = imgCtx.createImageData(cols, rows);

    const m = rescaleSlope || 1;
    const b = rescaleIntercept || 0;

    const wc = windowCenter;
    const ww = windowWidth || 1;
    const ymin = 0;
    const ymax = 255;

    const low = wc - ww / 2;
    const high = wc + ww / 2;

    for (let i = 0; i < storedValues.length; i++) {
      const sv = storedValues[i];
      const pv = sv * m + b; // physical value (HU pour CT)

      let v;
      if (pv <= low) v = ymin;
      else if (pv > high) v = ymax;
      else v = ((pv - low) / (high - low)) * (ymax - ymin) + ymin;

      const gray = Math.max(0, Math.min(255, Math.round(v)));
      const idx = i * 4;
      imgData.data[idx] = gray;
      imgData.data[idx + 1] = gray;
      imgData.data[idx + 2] = gray;
      imgData.data[idx + 3] = 255;
    }

    imgCtx.putImageData(imgData, 0, 0);

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const targetWidth = cols * zoom;
    const targetHeight = rows * zoom;
    const dx = (canvas.width - targetWidth) / 2 + pan.x;
    const dy = (canvas.height - targetHeight) / 2 + pan.y;

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(imgCanvas, 0, 0, cols, rows, dx, dy, targetWidth, targetHeight);
    ctx.restore();
  }, [currentFrame, windowCenter, windowWidth, zoom, pan]);

  // ===== Lecture DICOM : conserver 16 bits + slope/intercept + WW/WL =====
  const loadDicomFile = (file) =>
    new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = function (e) {
        try {
          const arrayBuffer = e.target.result;
          const byteArray = new Uint8Array(arrayBuffer);
          const dataSet = dicomParser.parseDicom(byteArray);

          const numberOfFrames = parseInt(
            dataSet.string("x00280008") || "1",
            10
          );

          const patientName = dataSet.string("x00100010") || "Unknown";
          const patientId = dataSet.string("x00100020") || "Unknown";
          const studyDate = dataSet.string("x00080020") || "Unknown";
          const modality = dataSet.string("x00080060") || "Unknown";

          const rows = dataSet.uint16("x00280010");
          const cols = dataSet.uint16("x00280011");
          const bitsAllocated = dataSet.uint16("x00280100");
          const pixelDataElement = dataSet.elements.x7fe00010;

          if (!rows || !cols || !pixelDataElement) {
            return resolve({ frames: [], studyInfo: null });
          }

          const rescaleSlope = parseFloat(
            dataSet.string("x00281053") || "1"
          );
          const rescaleIntercept = parseFloat(
            dataSet.string("x00281052") || "0"
          );
          const wcTag = dataSet.string("x00281050");
          const wwTag = dataSet.string("x00281051");
          const wc = wcTag ? parseFloat(wcTag.split("\\")[0]) : 40;
          const ww = wwTag ? parseFloat(wwTag.split("\\")[0]) : 80;

          const bytesPerPixel = bitsAllocated / 8;
          const expectedLength =
            rows * cols * bytesPerPixel * numberOfFrames;
          const actualLength = pixelDataElement.length;
          const length = Math.min(expectedLength, actualLength);

          const framesArray = [];

          if (bitsAllocated === 8) {
            const full = new Uint8Array(
              dataSet.byteArray.buffer,
              pixelDataElement.dataOffset,
              length
            );
            const frameSize = rows * cols;
            for (let f = 0; f < numberOfFrames; f++) {
              const start = f * frameSize;
              if (start + frameSize > full.length) break;
              const slice = full.slice(start, start + frameSize);
              const stored = new Uint16Array(frameSize);
              for (let i = 0; i < frameSize; i++) stored[i] = slice[i];
              framesArray.push({
                rows,
                cols,
                storedValues: stored,
                bitsAllocated,
                rescaleSlope,
                rescaleIntercept,
                windowCenter: wc,
                windowWidth: ww,
              });
            }
          } else {
            const full16 = new Uint16Array(
              dataSet.byteArray.buffer,
              pixelDataElement.dataOffset,
              length / 2
            );
            const frameSize16 = rows * cols;

            for (let f = 0; f < numberOfFrames; f++) {
              const start = f * frameSize16;
              if (start + frameSize16 > full16.length) break;
              const stored = full16.slice(start, start + frameSize16);
              framesArray.push({
                rows,
                cols,
                storedValues: stored,
                bitsAllocated,
                rescaleSlope,
                rescaleIntercept,
                windowCenter: wc,
                windowWidth: ww,
              });
            }
          }

          resolve({
            frames: framesArray,
            studyInfo: {
              patientName,
              patientId,
              studyDate,
              modality,
            },
          });
        } catch (err) {
          console.error("Error parsing DICOM:", err);
          resolve({ frames: [], studyInfo: null });
        }
      };
      reader.readAsArrayBuffer(file);
    });

  // ===== Drop fichier ou dossier =====
  const onDrop = useCallback(
    async (acceptedFiles) => {
      if (!acceptedFiles || acceptedFiles.length === 0) return;

      let allFrames = [];
      let info = null;

      for (const file of acceptedFiles) {
        const result = await loadDicomFile(file);
        if (result.frames.length > 0) {
          if (!info) info = result.studyInfo;
          allFrames = allFrames.concat(result.frames);
        }
      }

      if (allFrames.length > 0) {
        setStudyInfo(info);
        setFrames(allFrames);
        setCurrentFrameIndex(0);
        const f0 = allFrames[0];
        setWindowCenter(f0.windowCenter || 40);
        setWindowWidth(f0.windowWidth || 80);
        setZoom(1);
        setPan({ x: 0, y: 0 });
      }
    },
    []
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    multiple: true,
    accept: {
      "application/dicom": [".dcm"],
      "application/octet-stream": [".dcm"],
    },
  });

  // ===== souris viewport =====
  const handleWheel = (e) => {
    if (!currentFrame) return;
    e.preventDefault();
    const delta = e.deltaY > 0 ? -0.1 : 0.1;
    setZoom((z) => Math.min(5, Math.max(0.2, z + delta)));
  };

  const handleMouseDown = (e) => {
    if (!currentFrame) return;
    setIsPanning(true);
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      panAtStart: pan,
    };
  };

  const handleMouseMove = (e) => {
    if (!isPanning || !panStartRef.current) return;
    const dx = e.clientX - panStartRef.current.x;
    const dy = e.clientY - panStartRef.current.y;
    setPan({
      x: panStartRef.current.panAtStart.x + dx,
      y: panStartRef.current.panAtStart.y + dy,
    });
  };

  const handleMouseUp = () => {
    setIsPanning(false);
  };

  const resetView = () => {
    if (!currentFrame) return;
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setWindowCenter(currentFrame.windowCenter || 40);
    setWindowWidth(currentFrame.windowWidth || 80);
  };

  // ===== UI =====
  return (
    <div className="min-h-screen">
      {/* Top bar */}
      <header>
        <div>
          <div style={{ fontSize: 12, color: "#9ca3af" }}>DV</div>
          <div style={{ fontSize: 16, fontWeight: 600 }}>DICOM Viewer v2.0</div>
          <div style={{ fontSize: 11, color: "#9ca3af" }}>
            Tasnim project – medical imaging
          </div>
        </div>
        {studyInfo && (
          <div style={{ fontSize: 11, color: "#e5e7eb" }}>
            Patient: {studyInfo.patientName} &nbsp;&nbsp; Study:{" "}
            {studyInfo.studyDate} &nbsp;&nbsp; Modality: {studyInfo.modality}
          </div>
        )}
      </header>

      {/* Layout principal */}
      <main>
        {/* Colonne gauche élargie et professionnelle */}
        <aside className="w-72">
          <section>
            {studyInfo ? (
              <>
                <p>
                  <span style={{ color: "#9ca3af" }}>Patient:</span>{" "}
                  {studyInfo.patientName}
                </p>
                <p>
                  <span style={{ color: "#9ca3af" }}>ID:</span>{" "}
                  {studyInfo.patientId}
                </p>
                <p>
                  <span style={{ color: "#9ca3af" }}>Study date:</span>{" "}
                  {studyInfo.studyDate}
                </p>
                <p>
                  <span style={{ color: "#9ca3af" }}>Modality:</span>{" "}
                  {studyInfo.modality}
                </p>
              </>
            ) : (
              <p style={{ color: "#6b7280" }}>
                Drop un fichier ou un dossier DICOM pour afficher l’étude.
              </p>
            )}
          </section>

          <section>
            <h3>IMAGE STACK</h3>
            <p>
              Images:{" "}
              {frames.length > 0
                ? `${currentFrameIndex + 1} / ${frames.length}`
                : "0 / 0"}
            </p>
          </section>

          <section>
            <h4>CONTROLS</h4>
            <p>• Mouse wheel: Zoom</p>
            <p>• Click &amp; drag: Pan</p>
            <p>• Sliders: Window / Level, Slice</p>
          </section>
        </aside>

        {/* Viewport central */}
        <section
          className="viewport"
          {...getRootProps()}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
        >
          <div
            className="viewport-frame"
            style={
              isDragActive
                ? { boxShadow: "0 0 0 2px rgba(59,130,246,0.7)" }
                : undefined
            }
          >
            <input {...getInputProps()} />
            {currentFrame ? (
              <canvas ref={canvasRef} />
            ) : (
              <div className="placeholder">
                Glisse un fichier ou un dossier <b>.dcm</b> ici,
                <br />
                ou clique pour sélectionner plusieurs fichiers.
              </div>
            )}
          </div>
        </section>

        {/* Barre de contrôle inférieure */}
        {currentFrame && (
          <div className="controls-bar">
            {frames.length > 1 && (
              <div className="slice-group">
                <span className="controls-label">Slice</span>
                <input
                  className="controls-slider"
                  type="range"
                  min="0"
                  max={frames.length - 1}
                  value={currentFrameIndex}
                  onChange={(e) =>
                    setCurrentFrameIndex(Number(e.target.value))
                  }
                />
                <span className="controls-value">
                  {currentFrameIndex + 1}/{frames.length}
                </span>
              </div>
            )}

            <div className="controls-group">
              <div className="controls-row">
                <span className="controls-label">Window C</span>
                <input
                  className="controls-slider"
                  type="range"
                  min="-1000"
                  max="1000"
                  value={windowCenter}
                  onChange={(e) => setWindowCenter(Number(e.target.value))}
                />
                <span className="controls-value">{windowCenter}</span>
              </div>
              <div className="controls-row">
                <span className="controls-label">Window W</span>
                <input
                  className="controls-slider"
                  type="range"
                  min="1"
                  max="2000"
                  value={windowWidth}
                  onChange={(e) => setWindowWidth(Number(e.target.value))}
                />
                <span className="controls-value">{windowWidth}</span>
              </div>
            </div>

            <div className="reset-group">
              <div className="controls-row">
                <span className="controls-label">Zoom</span>
                <input
                  className="controls-slider"
                  type="range"
                  min="0.2"
                  max="5"
                  step="0.1"
                  value={zoom}
                  onChange={(e) => setZoom(Number(e.target.value))}
                />
              </div>
              <div
                className="controls-row"
                style={{ justifyContent: "space-between" }}
              >
                <button className="reset-button" onClick={resetView}>
                  Reset view
                </button>
                <div className="reset-status">
                  Zoom: {Math.round(zoom * 100)}% &nbsp;|&nbsp; WW/WL:{" "}
                  {windowWidth} / {windowCenter}
                </div>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

export default App;
