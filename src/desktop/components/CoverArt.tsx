import { memo, useEffect, useRef, useState } from 'react';
import { MusicIcon } from '../../core/components/Icons';
import { getImgReferrerPolicy } from '../../core/services/api';
import { fetchKuwoCover } from '../../core/services/kuwoCovers';
import { normalizeMusicUrl } from '../../core/services/musicUrl';

interface CoverArtProps {
  src?: string;
  kuwoId?: string | number;
  alt: string;
  className?: string;
  iconSize?: number;
  /** 正在播放的主封面设为 true：打开全屏动画期间直接命中已解码缓存，避免懒加载延迟重绘。 */
  eager?: boolean;
}

/** 封面块。props 全是原始值，memo 可以直接切断父级高频重渲染。 */
function CoverArt({ kuwoId, ...props }: CoverArtProps) {
  if (!props.src && kuwoId) return <KuwoCover key={kuwoId} id={kuwoId} {...props} />;
  return <span className={props.className ?? 'cover-art'}><Artwork {...props} /></span>;
}

function Artwork({ src, alt, iconSize = 42, eager = false }: CoverArtProps) {
  if (!src) return <MusicIcon size={iconSize} className="muted-text" />;
  return (
    <img src={src} alt={alt} referrerPolicy={getImgReferrerPolicy(src)}
      loading={eager ? 'eager' : 'lazy'} decoding={eager ? 'sync' : 'async'} />
  );
}

function KuwoCover({ id, ...props }: CoverArtProps & { id: string | number }) {
  const [src, setSrc] = useState('');
  const target = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (src) return;
    let controller: AbortController | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries[entries.length - 1]?.isIntersecting) {
        controller?.abort();
        controller = undefined;
        return;
      }
      if (!target.current || controller) return;
      const request = new AbortController();
      controller = request;
      void fetchKuwoCover(id, request.signal).then((url) => {
        if (!request.signal.aborted && url) setSrc(normalizeMusicUrl(url));
      });
    });
    observer.observe(target.current!);
    return () => {
      observer.disconnect();
      controller?.abort();
    };
  }, [id, src]);
  return <span ref={target} className={props.className ?? 'cover-art'}><Artwork {...props} src={src} /></span>;
}

export default memo(CoverArt);
