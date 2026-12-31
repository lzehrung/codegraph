class Animal
  SOUND = "..." # @def animal_sound=SOUND

  def self.create(*rest) = new(*rest) # @def create

  class << self
    def kinds = [name] # @def kinds
    alias all kinds # @def all @goto kinds
  end

  def speak # @def animal_speak=speak
    sound # @goto animal_sound_method=sound
  end

  def sound = SOUND # @def animal_sound_method=sound @goto animal_sound=SOUND
end

class Dog < Animal
  SOUND = "woof" # @def dog_sound=SOUND

  def speak # @def dog_speak=speak
    super + SOUND # @goto dog_sound=SOUND
  end

  def twice = speak * 2 # @goto dog_speak=speak
  def kinds = self.class.kinds # @goto kinds
end

Dog.create.twice # @goto create
Dog.new.sound # @goto animal_sound_method=sound
Dog.all # @goto all
Animal.missing_method rescue nil # @goto not_found=missing_method
