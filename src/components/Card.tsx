import { memo, type FC } from 'react';
import type { Character, CardStatus } from '../types/game';
import { Avatar } from './Avatar';
import { getCardDisplayName } from '../utils/cardDisplay';

interface CardProps {
  character: Character;
  status: CardStatus;
  onCardClick: (character: Character) => void;
  disabled?: boolean;
  deckSize?: number;
}

const CardComponent: FC<CardProps> = ({
  character,
  status,
  onCardClick,
  disabled = false,
  deckSize,
}) => {
  const isDown = status === 'discard';
  const displayName = getCardDisplayName(character);
  const fullName = character.name || displayName;
  const isDenseBoard = (deckSize ?? 90) > 30;

  const handleClick = () => {
    if (disabled) return;
    onCardClick(character);
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={disabled}
      aria-label={`${fullName}, ${isDown ? 'descartado' : 'em jogo'}`}
      aria-pressed={isDown}
      title={fullName}
      className={`group relative w-full min-w-[72px] sm:min-w-[84px] rounded-[8px] p-1.5 text-center cursor-pointer transition-all duration-150 ease-out select-none border focus-visible:ring-2 focus-visible:ring-[#2B2420] outline-none motion-reduce:transition-none ${
        isDown
          ? 'bg-[#E2DACD]/25 border-[#E2DACD]/60 opacity-45 scale-[0.98] shadow-none'
          : 'bg-[#FBF8F3] hover:bg-white border-[#E2DACD] hover:border-[#2B2420] shadow-2xs opacity-100 scale-100 hover:-translate-y-0.5'
      } ${disabled ? 'cursor-not-allowed opacity-30' : ''}`}
      style={{ touchAction: 'manipulation' }}
    >
      {/* Moldura da Imagem com proporção 1:1 e acabamento neutro do design system */}
      <div className="w-full aspect-square rounded-[6px] cara-frame-thumb overflow-hidden bg-[#FAF6F0] mb-1.5 flex items-center justify-center relative">
        {character.imageUrl ? (
          <img
            src={character.imageUrl}
            alt={fullName}
            loading="lazy"
            decoding="async"
            className={`w-full h-full object-cover cara-img transition-transform duration-150 pointer-events-none ${
              isDown
                ? 'grayscale-[85%] brightness-90'
                : 'group-hover:scale-[1.12]'
            }`}
          />
        ) : (
          <Avatar
            character={character}
            className={`w-full h-full rounded-[6px] transition-all duration-150 ${
              isDown ? 'grayscale-[85%] brightness-90' : ''
            }`}
          />
        )}
      </div>

      {/* Nome da Carta: Opção B — tamanho proporcional à densidade do baralho com quebra natural em até 2 linhas */}
      <div className="w-full min-h-[2.6em] flex items-center justify-center text-center px-0.5">
        <span
          className={`w-full font-sans font-medium leading-[1.2] line-clamp-2 break-words transition-colors duration-150 ${
            isDenseBoard ? 'text-xs sm:text-[13px]' : 'text-[13px] sm:text-sm'
          } ${isDown ? 'text-[#A39A90]' : 'text-[#2B2420]'}`}
        >
          {displayName}
        </span>
      </div>
    </button>
  );
};

export const Card = memo(CardComponent, (prev, next) => {
  return (
    prev.status === next.status &&
    prev.disabled === next.disabled &&
    prev.deckSize === next.deckSize &&
    prev.character.id === next.character.id &&
    prev.character.name === next.character.name &&
    prev.character.nickname === next.character.nickname &&
    prev.character.imageUrl === next.character.imageUrl &&
    prev.onCardClick === next.onCardClick
  );
});
