import { Composition, Folder } from "remotion";
import { Film, Titles } from "./Composition";

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="CyberStar"
        component={Film}
        durationInFrames={1680}
        width={1920}
        height={1080}
        fps={30}
      />
      <Composition
        id="CyberStar-Vertical"
        component={Film}
        durationInFrames={1680}
        width={1080}
        height={1920}
        fps={30}
      />
      <Folder name="Graphics">
        <Composition
          id="Titles-wide"
          component={Titles}
          durationInFrames={1680}
          width={1920}
          height={1080}
          fps={30}
        />
        <Composition
          id="Titles-tall"
          component={Titles}
          durationInFrames={1680}
          width={1080}
          height={1920}
          fps={30}
        />
      </Folder>
    </>
  );
};
