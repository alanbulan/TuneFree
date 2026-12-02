import { memo } from 'react';
import { MusicIcon } from '../../core/components/Icons';
import { getImgReferrerPolicy } from '../../core/services/api';

interface CoverArtProps {
  src?: string;
  alt: string;
  className?: string;
  iconSize?: number;
  /** 正在播放的主封面设为 true：打开全屏动画期间直接命中已解码缓存，避免懒加载延迟重绘。 */
  eager?: boolean;
}

/** 封面块。props 全是原始值，memo 可以直接切断父级高频重渲染。 */
function CoverArt({ src, alt, className = 'cover-art', iconSize = 42, eager = false }: CoverArtProps) {
  return (
    <div className={className}>
      {src ? (
        <img
          src={src}
          alt={alt}
          referrerPolicy={getImgReferrerPolicy(src)}
          loading={eager ? 'eager' : 'lazy'}
          decoding={eager ? 'sync' : 'async'}
        />
      ) : (
        <MusicIcon size={iconSize} className="muted-text" />
      )}
    </div>
  );
}

export default memo(CoverArt);
