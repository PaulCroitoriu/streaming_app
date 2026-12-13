// manifest.js — parse the DASH .mpd into representations the player can use.

const DASH_BASE_URL = "/dash/";

// resolve DASH template placeholders into a segment url
export function resolveSegmentTemplate(
  segmentUrlTemplate,
  representationId,
  segmentNumber
) {
  return segmentUrlTemplate
    .replace("$RepresentationID$", representationId)
    .replace(/\$Number(?:%0?(\d+)d)?\$/, (_, paddingWidth) =>
      String(segmentNumber).padStart(Number(paddingWidth || 0), "0")
    )
    .replace("$ext$", "m4s");
}

export class Representation {
  constructor(properties) { Object.assign(this, properties); }

  getInitializationSegmentUrl() {
    return DASH_BASE_URL + resolveSegmentTemplate(
      this.initializationTemplate,
      this.id,
      0
    );
  }

  getMediaSegmentUrl(segmentNumber) {
    return DASH_BASE_URL + resolveSegmentTemplate(
      this.mediaTemplate,
      this.id,
      segmentNumber
    );
  }

  getSourceBufferMimeType() {
    return `${this.mimeType}; codecs="${this.codecs}"`;
  }
}


function countSegments(segmentTemplate) {
  const timelineEntries = segmentTemplate.querySelectorAll("SegmentTimeline > S")

  let segmentCount = 0;

  for (const timelineEntry of timelineEntries) {
    const repeatCount = Number(timelineEntry.getAttribute("r") || 0);

    segmentCount += repeatCount + 1;
  }

  return segmentCount;
}

// convert an ISO 8601 duration like "PT7M55.2S" to seconds
function parseIsoDuration(value) {
  const match = /^PT(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?$/.exec(value || "");

  if (!match) {
    return null;
  }

  const [, hours = 0, minutes = 0, seconds = 0] = match;

  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

export async function parseManifest(manifestUrl) {
  const response = await fetch(manifestUrl);

  if (!response.ok) {
    throw new Error(`failed to load manifest: Http ${response.status}`);
  }

  const manifestXml = await response.text();
  const manifestDocument = new DOMParser().parseFromString(
    manifestXml,
    "application/xml"
  );

  if (manifestDocument.querySelector("parsererror")) {
    throw new Error("Invalid DASH manifest XML.");
  }

  const videoRepresentations = [];
  let audioRepresentation = null;

  const adaptationSets = manifestDocument.querySelectorAll("AdaptationSet");

  for (const adaptationSet of adaptationSets) {
    const contentType = adaptationSet.getAttribute("contentType");
    const defaultSegmentTemplate = adaptationSet.querySelector(":scope > SegmentTemplate");
    const representationElements = adaptationSet.querySelectorAll("Representation");

    for (const representationElement of representationElements) {
      const segmentTemplate =
        representationElement.querySelector("SegmentTemplate")
        || defaultSegmentTemplate;

      if (!segmentTemplate) continue;

      const representation = new Representation({
        id: representationElement.getAttribute("id"),
        contentType,

        mimeType: representationElement.getAttribute("mimeType")
          || adaptationSet.getAttribute("mimeType")
          || (contentType === "video" ? "video/mp4" : "audio/mp4"),

        codecs: representationElement.getAttribute("codecs")
          || adaptationSet.getAttribute("codecs"),

        bandwidth: Number(
          representationElement.getAttribute("bandwidth")
        ),

        width: Number(
          representationElement.getAttribute("width") || 0
        ),

        height: Number(
          representationElement.getAttribute("height") || 0
        ),

        initializationTemplate: segmentTemplate.getAttribute("initialization"),

        mediaTemplate: segmentTemplate.getAttribute("media"),

        startNumber: Number(
          segmentTemplate.getAttribute("startNumber") || 1
        ),

        segmentCount: countSegments(segmentTemplate),
      });

      if (contentType === "video") {
        videoRepresentations.push(representation);
      } else if (contentType === "audio") {
        audioRepresentation = representation;
      }
    }
  }

  // sort by ascending bitrate for ABR quality selection
  videoRepresentations.sort((a, b) => a.bandwidth - b.bandwidth);

  const videoDurationSeconds = parseIsoDuration(manifestDocument.documentElement.getAttribute("mediaPresentationDuration"));

  return { videoRepresentations, audioRepresentation, videoDurationSeconds };
}
